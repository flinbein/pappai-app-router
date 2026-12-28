import assert from 'node:assert/strict';
import test from 'node:test';
import { due, fullest, measure, shown } from '../src/rotation.mjs';
import { error, workerWorld } from './fake-agent.mjs';

const rotate = {maxTokens: 1000, maxSize: '1MB', maxAge: '1d'};
/** A key whose session S1 has finished one turn. */
const used = async (t, options) => { const w = workerWorld(t, options); w.put(1); await w.tick(); return w; };
const endOf = async (w, session = w.session()) => { w.agent.end(session); await w.tick(0); };

test('when a session is due', () => {
  const at = (state, age = 0) => due({usage: {tokens: 0, window: 10_000}, size: 0, ...state}, 5, rotate, 5 + age);
  assert.deepEqual([at({}), at({usage: {tokens: 1000, window: 10_000}}), at({usage: {tokens: 801, window: 1000}}), at({usage: undefined}), at({size: 1e6}), at({}, 864e5)], [null, 'tokens', 'tokens', null, 'size', 'age']);
});

test('how full a session is, for people', () => {
  const of = (state, age = 0) => shown(fullest(measure(state, 5, {maxTokens: 1000, maxSize: '100MB', maxAge: '7d'}, 5 + age)));
  assert.deepEqual([of({usage: {tokens: 400, window: 1000}}), of({size: 52_400_000}), of({size: 1_250_000}), of({}, 4.6 * 864e5)],
    [{tokens: 400, limit: 800}, {size: '52MB', limit: '100MB'}, {size: '1.2MB', limit: '100MB'}, {age: '4d', limit: '7d'}]);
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

// ---- What the agent is told and asks for

const RENEW = {defaults: {rotate: {maxSize: '100MB', renewFrom: 0.5}}};
/** The next event reaches the agent, and its turn ends. Returns the message. */
const next = async (w, n) => { w.put(n); await w.tick(); const text = w.agent.inputs().at(-1); await endOf(w); return JSON.parse(text); };

test('the next events say that a limit comes near, once and then once more at 90%', async t => {
  const w = await used(t, RENEW);
  w.agent.state.size = 52e6;
  await endOf(w);
  assert.equal(w.agent.inputs().length, 1, 'a notice starts no turn');
  assert.deepEqual((await next(w, 2)).notice, {size: '52MB', limit: '100MB'});
  assert.equal((await next(w, 3)).notice, undefined);
  w.agent.state.size = 91e6;
  await next(w, 4);
  assert.deepEqual((await next(w, 5)).notice, {size: '91MB', limit: '100MB'});
  assert.equal((await next(w, 6)).notice, undefined);
  assert.equal(w.session(), 'S1');
});

test('without renewFrom nobody is told', async t => {
  const w = await used(t, {defaults: {rotate: {maxSize: '100MB'}}});
  w.agent.state.size = 95e6;
  await endOf(w);
  assert.equal((await next(w, 2)).notice, undefined);
});

test('a notice waits over a restart and for a message that can carry it', async t => {
  const w = await used(t, RENEW);
  w.agent.state.size = 52e6;
  await endOf(w);
  w.restart();
  w.store.enqueue({key: 'k', track: null, batch: null, source: 'chat', absent: 'enqueue', steer: false, body: {text: 'by hand'}}); w.worker.wake();
  await w.tick(); await endOf(w);
  assert.equal(w.agent.inputs().at(-1), 'by hand');
  assert.ok((await next(w, 2)).notice);
});

test('an agent that asks for a new session gets it after its turn, also over a restart', async t => {
  const w = await used(t, RENEW);
  w.store.addSubscription('k', sub);
  w.worker.ask('renew');
  await w.tick(0);
  assert.equal(w.agent.named('handoff').length, 0, 'not during the turn');
  w.restart();
  await endOf(w);
  const {next: made} = w.store.key('k');
  assert.deepEqual([w.agent.named('handoff').length, made !== null], [1, true]);
  await endOf(w, made); await w.tick();
  const {session, want, warned} = w.store.key('k');
  assert.deepEqual([session, want, warned, w.store.subscriptions('k').length], [made, null, 0, 1]);
  await w.tick(60_000);
  assert.equal(w.agent.named('handoff').length, 1);
});

test('a wish that cannot be met is given up', async t => {
  const w = await used(t, RENEW);
  w.worker.ask('renew');
  w.agent.fail('handoff', error('agent.provider_error'), 3);
  await endOf(w);
  for (const ms of [1000, 2000, 5000, 60_000]) await w.tick(ms);
  assert.deepEqual([w.agent.named('handoff').length, w.session(), w.store.key('k').want], [3, 'S1', null]);
});

test('an agent that asks for a compaction gets it after its turn, and no turn of its own follows', async t => {
  const w = await used(t);
  w.worker.ask('compact');
  await w.tick(0);
  assert.equal(w.agent.named('compact').length, 0, 'not during the turn');
  w.agent.state.tokens = 900;
  await endOf(w);
  assert.deepEqual([w.agent.named('compact').length, w.agent.named('handoff').length, w.store.key('k').want], [1, 0, null], 'full of tokens: the compaction comes first');
  w.put(2); await w.tick();
  assert.equal(w.agent.inputs().length, 1, 'events wait for its end');
  w.agent.state.tokens = 10;
  await endOf(w); await w.tick();
  assert.deepEqual([w.sent().at(-1), w.session()], [[2], 'S1']);
  await endOf(w); await w.tick(60_000);
  assert.deepEqual([w.agent.named('compact').length, w.agent.inputs().length], [1, 2]);
});

test('a compaction that does not help is followed by a new session, one that would not help is left out', async t => {
  const w = await used(t);
  w.worker.ask('compact');
  w.agent.state.tokens = 900;
  await endOf(w);
  await endOf(w);
  assert.deepEqual([w.agent.named('compact').length, w.agent.named('handoff').length], [1, 1]);
  const big = await (async () => { t.mock.timers.reset(); return used(t); })();
  big.worker.ask('compact');
  big.agent.state.size = 60e6;
  await endOf(big);
  assert.deepEqual([big.agent.named('compact').length, big.agent.named('handoff').length], [0, 1]);
});

test('an agent APP without compaction stops nothing', async t => {
  const w = await used(t);
  w.worker.ask('compact');
  w.agent.fail('compact', error('pappai.method_not_found'));
  await endOf(w);
  w.put(2); await w.tick();
  assert.deepEqual([w.sent().at(-1), w.store.key('k').want, w.logs.some(l => l.includes('compacted'))], [[2], null, true]);
});

test('a compaction frees the notices of the next approach', async t => {
  const w = await used(t, {defaults: {rotate: {renewFrom: 0.5}}});
  w.agent.state.tokens = 500;
  await endOf(w);
  w.worker.ask('compact');
  w.put(2); await w.tick(); await endOf(w);
  w.agent.state.tokens = 10;
  await endOf(w);
  assert.equal(w.store.key('k').warned, 0);
  w.agent.state.tokens = 500;
  await next(w, 3);
  assert.deepEqual((await next(w, 4)).notice, {tokens: 500, limit: 800});
});

test('a wish for a new session is stronger than one for a compaction', async t => {
  const w = await used(t, RENEW);
  w.worker.ask('renew'); w.worker.ask('compact');
  await endOf(w);
  assert.deepEqual([w.agent.named('compact').length, w.agent.named('handoff').length], [0, 1]);
});
