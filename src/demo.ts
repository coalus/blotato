import assert from 'node:assert/strict';
import { connect } from './db.ts';
import { comment, message, publish } from './engine.ts';
import { consoleAdapter } from './adapter.ts';
import { sendOne } from './worker.ts';

const account = 'ig:bakeshop';
let db = connect();
try {
  await publish(db, { id: 'pricing', account, keyword: 'pricing', publicReply: 'Sent you a DM!',
    prompt: 'What email address should I use?', linkText: 'Here you go: https://example.com/pricing' });
  const event = { account, id: 'comment-42', post: 'post-7', participant: 'alice', text: 'Pricing', at: Date.now() };
  const run = await comment(db, event);
  assert.ok(run);
  assert.equal(await comment(db, event), run);
  await sendOne(db, consoleAdapter);
  await sendOne(db, consoleAdapter);

  const wait = await db.inspect(run);
  assert.equal(wait?.run.phase, 'waiting');
  console.log('Waiting. Disconnecting the client and resuming from PostgreSQL.');
  await db.close();
  db = connect();
  const reply = { account, id: 'dm-19', participant: 'alice', at: Date.now(),
    text: 'alice@example.com', replyTo: String(wait.run.prompt_id) };
  await message(db, reply);
  await message(db, reply);
  await sendOne(db, consoleAdapter);
  assert.equal(await sendOne(db, consoleAdapter), false);
  assert.equal((await db.inspect(run))?.run.phase, 'done');
  console.log('Done. Three sends, including one pricing link.');
} finally {
  await db.close();
}
