import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { connect, type Store } from '../src/db.ts';
import { comment, message, publish } from '../src/engine.ts';
import { buildApp } from '../src/server.ts';
import type { Action, Adapter } from '../src/types.ts';
import { sendOne } from '../src/worker.ts';

const campaign = { id: 'price', keyword: 'pricing', publicReply: 'Sent!', prompt: 'Email?',
  linkText: 'https://example.com/pricing' };
const trigger = { id: 'comment', participant: 'alice', post: 'post', text: ' PRICING ' };

function connection(t: TestContext) {
  const db = connect();
  t.after(() => db.close());
  return db;
}

async function session<T>(work: (db: Store, app: FastifyInstance) => Promise<T>) {
  const db = connect();
  const app = buildApp(db);
  try { return await work(db, app); }
  finally { await app.close(); await db.close(); }
}

function recordingAdapter(sent: Action[]): Adapter {
  return { send: async action => {
    sent.push(action);
    return { status: 'accepted', receipt: { id: action.id, at: Date.now() } };
  } };
}

test('a campaign survives an edit, webhook redelivery and a restart while waiting', async () => {
  const account = 'ig:shop';
  const sent: Action[] = [];
  const adapter = recordingAdapter(sent);
  const runId = await session(async (db, app) => {
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
    assert.equal((await post('/campaigns', { ...campaign, account })).statusCode, 201);
    const event = { ...trigger, account, at: Date.now() };
    const first = (await post('/events/comments', event)).json();
    assert.ok(first.runId);
    assert.deepEqual((await post('/events/comments', event)).json(), first);
    assert.equal((await post('/campaigns', { ...campaign, account, linkText: 'https://example.com/v2' })).json().version, 2);
    await sendOne(db, adapter);
    await sendOne(db, adapter);
    assert.equal((await app.inject('/runs/' + first.runId)).json().run.phase, 'waiting');
    return first.runId as string;
  });
  await session(async (db, app) => {
    const reply = { account, participant: 'alice', id: 'dm', at: Date.now(),
      text: 'alice@example.com', replyTo: sent[1].id };
    for (let i = 0; i < 2; i++) {
      assert.equal((await app.inject({ method: 'POST', url: '/events/messages', payload: reply })).statusCode, 200);
    }
    await sendOne(db, adapter);
    assert.equal(await sendOne(db, adapter), false);
    assert.deepEqual(sent.map(a => [a.step, a.target, a.body]), [
      ['public_reply', 'comment', 'Sent!'], ['prompt', 'comment', 'Email?'], ['link', 'alice', campaign.linkText],
    ]);
    const { run } = (await app.inject('/runs/' + runId)).json();
    assert.equal(run.phase, 'done');
    assert.equal(run.email, reply.text);
  });
});

test('two replies racing prompt confirmation produce one link', async t => {
  const account = 'ig:early';
  const db = connection(t), inbox = connection(t);
  await publish(db, { ...campaign, account });
  const runId = await comment(db, { ...trigger, account, at: Date.now() });
  assert.ok(runId);
  await sendOne(db, recordingAdapter([]));
  await sendOne(db, { send: async prompt => {
    const reply = { account, participant: 'alice', at: Date.now(), replyTo: prompt.id };
    await Promise.all([
      message(inbox, { ...reply, id: 'a', text: 'a@example.com' }),
      message(db, { ...reply, id: 'b', text: 'b@example.com' }),
    ]);
    return { status: 'accepted', receipt: { id: prompt.id, at: Date.now() } };
  } });
  const sent: Action[] = [];
  await Promise.all([sendOne(db, recordingAdapter(sent)), sendOne(inbox, recordingAdapter(sent))]);
  assert.deepEqual(sent.map(a => [a.runId, a.step]), [[runId, 'link']]);
  assert.equal((await db.inspect(runId))?.run.phase, 'done');
});

test('a lost acknowledgement does not send the public reply twice', async t => {
  const account = 'ig:timeout';
  const db = connection(t);
  await publish(db, { ...campaign, account });
  const runId = await comment(db, { ...trigger, account, at: Date.now() });
  assert.ok(runId);
  const delivered: Action[] = [];
  await sendOne(db, { send: async action => {
    delivered.push(action);
    throw new Error('connection reset after provider acceptance');
  } });
  assert.equal(await sendOne(connection(t), recordingAdapter(delivered)), false);
  assert.deepEqual(delivered.map(a => [a.runId, a.step]), [[runId, 'public_reply']]);
  const result = await db.inspect(runId);
  assert.equal(result?.run.phase, 'unknown');
  assert.deepEqual(result?.actions.map(a => a.state), ['unknown']);
});
