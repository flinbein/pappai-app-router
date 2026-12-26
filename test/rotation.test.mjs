import assert from 'node:assert/strict';
import test from 'node:test';
import { due } from '../src/rotation.mjs';
import { error, workerWorld } from './fake-agent.mjs';

const rotate = {maxTokens: 1000, maxSize: '1MB', maxAge: '1d'};
/** A key whose session S1 has finished one turn. */
const used = async (t, options) => { const w = workerWorld(t, options); w.put(1); await w.tick(); return w; };
const endOf = async (w, session = w.session()) => { w.agent.end(session); await w.tick(0); };

test('when a session is due', () => {
  const at = (state, age = 0) => due({usage: {tokens: 0, window: 10_000}, size: 0, ...state}, 5, rotate, 5 + age);
  assert.deepEqual([at({}), at({usage: {tokens: 1000, window: 10_000}}), at({usage: {tokens: 801, window: 1000}}), at({usage: undefined}), at({size: 1e6}), at({}, 864e5)], [null, 'tokens', 'tokens', null, 'size', 'age']);
});

test('a session that is due hands over at once, and events wait for the new one', async t => {
  const w = await used(t);
  w.agent.state.tokens = 900;
  w.put(2);
  await endOf(w);
  const accept = JSON.parse(w.agent.inputs()[1]);
  assert.deepEqual(accept, {handoff: 'SUMMARY'});
  const {session, next} = w.store.key('k');
  assert.deepEqual([session, next !== null, w.agent.sessions.has('S1')], ['S1', true, true], 'the old session stays until the new one has read the summary');
  await w.tick();
  assert.equal(w.agent.inputs().length, 2);
  w.agent.state.tokens = 10;
  await endOf(w, next); await w.tick();
  assert.deepEqual([w.session(), w.store.key('k').next, w.agent.sessions.has('S1'), w.sent().at(-1)], [next, null, false, [2]]);
  assert.deepEqual(w.changes, [['bound', 'S1'], ['rebound', next]]);
  assert.ok(!w.logs.join().includes('SUMMARY'));
});

test('a restart in the middle begins again and leaves no session behind', async t => {
  const w = await used(t);
  w.agent.state.tokens = 900;
  await endOf(w);
  const half = w.store.key('k').next;
  w.restart(); await w.tick(0);
  const {session, next} = w.store.key('k');
  assert.deepEqual([session, w.agent.sessions.has(half), next !== null && next !== half], ['S1', false, true]);
  await endOf(w, next);
  assert.deepEqual([w.session(), w.agent.sessions.size], [next, 1]);
});

test('without a summary the old session goes on', async t => {
  const w = await used(t);
  w.agent.state.tokens = 900;
  w.agent.fail('handoff', error('agent.provider_error'), 3);
  w.put(2);
  await endOf(w);
  for (const ms of [1000, 2000, 200]) await w.tick(ms);
  assert.deepEqual([w.agent.named('handoff').length, w.session(), w.sent().at(-1)], [3, 'S1', [2]]);
  await endOf(w);
  assert.equal(w.agent.named('handoff').length, 4, 'the next end tries again');
});

test('a new session that does not accept the summary is deleted', async t => {
  const w = await used(t);
  w.agent.state.tokens = 900;
  await endOf(w);
  w.put(2);
  for (let i = 0; i < 5; i++) {
    const {next} = w.store.key('k');
    if (next) { w.agent.end(next, 'failed'); await w.tick(0); assert.equal(w.agent.sessions.has(next), false); }
    await w.tick(5000);
  }
  assert.deepEqual([w.session(), w.agent.named('handoff').length, w.sent().at(-1)], ['S1', 3, [2]], 'after three times the old session goes on');
});

test('a half-made session is deleted even when its APP starts later than the router', async t => {
  const w = await used(t);
  w.agent.state.tokens = 900;
  await endOf(w);
  const half = w.store.key('k').next;
  w.agent.fail('delete', error('pappai.app_stopped'));
  w.put(2);
  w.agent.state.tokens = 10;
  w.restart(); await w.tick();
  assert.deepEqual([w.agent.sessions.has(half), w.sent().at(-1)], [true, [2]], 'the key does not wait for it');
  await w.tidy();
  assert.deepEqual([w.agent.sessions.has(half), w.store.orphans()], [false, []]);
});

test('a session that takes no more input is replaced, in the last resort without a summary', async t => {
  const w = await used(t);
  await endOf(w);
  w.agent.fail('send', error('agent.session_too_large'));
  w.agent.fail('handoff', error('agent.provider_error'), 3);
  w.put(2); await w.tick();
  for (const ms of [1000, 2000, 200]) await w.tick(ms);
  assert.deepEqual([w.session() !== 'S1', w.agent.sessions.has('S1')], [true, false]);
  const last = JSON.parse(w.agent.inputs().at(-1));
  assert.deepEqual([last.handoff, last.events.map(e => e.data.n)], [null, [2]]);
});

const sub = {node: 'CRON', events: 'daily', reason: 'R', track: null};

test('clear forgets the session and its subscriptions; with a handoff both stay', async t => {
  const w = await used(t);
  w.store.addSubscription('k', sub);
  const kept = w.worker.clear({handoff: true});
  await endOf(w);
  await endOf(w, w.store.key('k').next);
  await kept;
  assert.deepEqual([w.session() !== 'S1', w.store.subscriptions('k').length], [true, 1]);
  const old = w.session();
  w.put(5); await w.tick();
  await w.worker.clear({});
  assert.deepEqual([w.session(), w.store.key('k').turn, w.store.subscriptions('k').length, w.agent.sessions.has(old), w.changes.at(-1)[0]], [null, null, 0, false, 'unbound']);
});

test('switch moves the key to another APP with what its lease allows', async t => {
  const w = await used(t, {chat: {model: 'gpt', instructions: 'Chat.'}});
  w.store.addSubscription('k', sub);
  w.store.addSubscription('k', {...sub, events: 'hourly'});
  w.denied.add('claude:hourly');
  const done = w.worker.switchTo('claude');
  await endOf(w);
  const {next} = w.store.key('k'), made = w.agent.sessions.get(next);
  assert.deepEqual([made.app, made.settings.model, made.settings.instructions.endsWith('Chat.')], ['claude', undefined, true]);
  assert.deepEqual(JSON.parse(w.agent.inputs().at(-1)), {handoff: 'SUMMARY', dropped: [{node: 'CRON', events: 'hourly', reason: 'R'}]});
  await endOf(w, next);
  await done;
  assert.deepEqual([w.store.key('k').app, w.session(), w.store.subscriptions('k').map(s => s.events)], ['claude', next, ['daily']]);
  assert.deepEqual(w.agent.named('delete').map(c => [c.app, c.input.session]), [['codex', 'S1']]);
});

test('a switch that fails changes nothing', async t => {
  const w = await used(t);
  await endOf(w);
  w.agent.fail('create', error('account_unavailable'));
  await assert.rejects(w.worker.switchTo('claude'), {code: 'account_unavailable'});
  assert.deepEqual([w.store.key('k').app, w.session(), w.store.key('k').next], ['codex', 'S1', null]);
});

test('a deleted key leaves nothing, also when its agent does not answer', async t => {
  const w = await used(t);
  w.agent.fail('delete', error('account_unavailable'));
  w.put(2);
  await w.worker.remove();
  assert.equal(w.agent.sessions.size, 1);
  await w.tidy();
  assert.deepEqual([w.store.key('k'), w.store.count('k'), w.agent.sessions.size, w.changes.at(-1)], [null, 0, 0, ['unbound', 'S1']]);
});

test('a busy account does not cost a session its context', async t => {
  const w = await used(t);
  await endOf(w);
  w.agent.fail('send', error('agent.session_too_large'));
  w.agent.fail('handoff', error('agent.busy'), 3); w.agent.fail('handoff', error('account_unavailable'), 2);
  w.put(2); await w.tick();
  for (const ms of [1000, 2000, 5000, 15_000, 30_000]) await w.tick(ms);
  assert.ok(w.store.key('k').next, 'the handoff goes on when there is room');
  await endOf(w, w.store.key('k').next); await w.tick();
  assert.deepEqual([w.agent.inputs().some(i => i.includes('"handoff":null')), w.sent().at(-1)], [false, [2]]);
});

test('a command does not wait for a new session that reads its summary', async t => {
  const w = await used(t);
  w.agent.state.tokens = 900;
  await endOf(w);
  const {next} = w.store.key('k');
  assert.ok(next);
  let done = false;
  void w.worker.clear({}).then(() => { done = true; });
  await w.tick(0); await w.tidy();
  assert.deepEqual([done, w.session(), w.store.key('k').next, w.agent.sessions.size], [true, null, null, 0]);
});

test('a summary that is never read ends the attempt', async t => {
  const w = await used(t);
  w.agent.state.tokens = 900;
  await endOf(w);
  const {next} = w.store.key('k');
  for (let i = 0; i < 11; i++) await w.tick(60_000);
  assert.notEqual(w.store.key('k').next, next);
  assert.equal(w.session(), 'S1');
});

test('a key whose agent APP was deleted can be cleared', async t => {
  const w = await used(t);
  w.agent.fail('delete', error('pappai.not_found'));
  await w.worker.clear({}); await w.tick(0);
  assert.deepEqual([w.session(), w.store.orphans()], [null, []]);
});

test('a cleared key does not renew its fresh session', async t => {
  const w = await used(t);
  w.agent.state.tokens = 900;
  w.agent.fail('handoff', error('agent.provider_error'));
  await endOf(w);
  await w.worker.clear({});
  w.agent.state.tokens = 10;
  w.put(2); await w.tick(1000); await w.tick();
  await endOf(w); await w.tick(5000);
  assert.equal(w.agent.named('handoff').length, 1);
});
