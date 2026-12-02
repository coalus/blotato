# From a comment to a DM

Alice comments “pricing” on a shop’s post. The shop replies publicly, asks for her email in a DM, then sends her a pricing link when she answers.

![Comments and DMs enter through an event handler. Postgres holds the conversation and pending sends. A worker delivers replies through Instagram.](docs/architecture.png)

## Run it

Use Node.js 22.18 or later as a regular user.

```sh
npm ci
npm run demo
```

The demo starts a temporary PostgreSQL 17 server, delivers Alice’s comment twice, disconnects while she’s answering, then resumes and delivers her DM twice. The console adapter prints three sends. Run `npm test` for the integration tests, or `npm run dev` to try the Fastify API on `127.0.0.1:3000`.

## How it works

A campaign has a fixed sequence. The customer picks the connected account, posts, keyword and message text. Each run keeps the campaign version it started with, so editing the link won’t change a conversation already in progress.

The handler records the incoming event and queues the next send in one Postgres transaction. Provider event IDs are unique within an account and event type. Only one run can own a participant’s conversation on that account. If two campaigns asked Alice for an email at once, her answer wouldn’t tell us which link to send.

Workers claim pending sends with `FOR NO KEY UPDATE SKIP LOCKED` and commit before calling the platform. A worker saves the receipt and advances the run together. Waiting for an email costs a database row. If Alice answers before the prompt receipt is saved, the transaction that records the receipt also checks for her reply.

An explicit rate limit backs off that account while others keep sending. If the worker loses the response or dies mid-send, the platform may already have delivered the DM. The worker records the uncertain outcome as `unknown` and stops the run. After a crash, another worker does this when the send lease expires.

## Integration

Fastify accepts trusted, normalized events. `POST /campaigns` publishes a version, `POST /events/comments` and `POST /events/messages` handle incoming events, and `GET /runs/:id` shows the run and its sends. The [integration test](test/integration.test.ts) includes example requests. Another network can reuse the same flow if its integration can privately reply to a commenter and identify that person’s subsequent DMs. The [adapter](src/types.ts) owns the delivery rules.

To run against a Supabase project, apply the [Postgres migrations](supabase/migrations) with `supabase db push` in the linked project. Create login roles `automation_app` and `analytics_ro`, then apply [their grants](scripts/grants.sql) as the schema owner. Set `AUTOMATION_DATABASE_URL` and `AUTOMATION_READ_URL` to the respective Postgres connection strings and run `npm start`. The app uses the private `automation` schema.

## AI use

I used AI to generate the code and tests from my voice brief and our discussion of the architectural details. AI also helped refine the design and draw the sketch.
