import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';
import { consoleAdapter } from './adapter.ts';
import { connect, type Store } from './db.ts';
import { CampaignError, comment, expireWaits, message, publish } from './engine.ts';
import type { Campaign, CommentEvent, MessageEvent } from './types.ts';
import { sendOne } from './worker.ts';

const text = { type: 'string', pattern: '\\S' };
const timestamp = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const event = { id: text, account: text, participant: text, text, at: timestamp };

function body(properties: Record<string, object>, optional: string[] = []) {
  return { body: { type: 'object', properties,
    required: Object.keys(properties).filter(key => !optional.includes(key)) } };
}

export function buildApp(db: Store) {
  const app = Fastify({ bodyLimit: 16_384, ajv: { customOptions: { coerceTypes: false } } });
  app.removeContentTypeParser('text/plain');
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err instanceof CampaignError ? err.status : err.statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: err.message });
    }
    req.log.error({ err }, 'Request failed');
    return reply.code(500).send({ error: 'Internal error' });
  });
  app.post<{ Body: Campaign }>('/campaigns', {
    schema: body({ id: text, account: text, post: text, keyword: text, publicReply: text,
      prompt: text, linkText: text }, ['post']),
  }, async (req, reply) => reply.code(201).send({ version: await publish(db, req.body) }));

  app.post<{ Body: CommentEvent }>('/events/comments', {
    schema: body({ ...event, post: text }),
  }, async req => {
    await expireWaits(db);
    return { runId: await comment(db, req.body) };
  });
  app.post<{ Body: MessageEvent }>('/events/messages', {
    schema: body({ ...event, replyTo: text }, ['replyTo']),
  }, async req => {
    await expireWaits(db);
    await message(db, req.body);
    return { received: true };
  });
  app.get<{ Params: { id: string } }>('/runs/:id', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const run = await db.inspect(req.params.id);
    return run ?? reply.code(404).send({ error: 'Run not found' });
  });
  return app;
}

if (import.meta.main) {
  const db = connect();
  const app = buildApp(db);
  let closing: Promise<void> | undefined;
  const stop = () => { closing ??= app.close(); };
  try {
    const address = await app.listen({ port: Number(process.env.PORT ?? 3000), host: '127.0.0.1' });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    console.log(`Listening on ${address}`);
    while (!closing) {
      const sent = await sendOne(db, consoleAdapter);
      if (!sent) await sleep(250);
    }
  } finally {
    stop();
    await closing;
    await db.close();
  }
}
