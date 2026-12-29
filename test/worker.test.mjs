import assert from 'node:assert/strict';
import test from 'node:test';
import { error, flush, workerWorld } from './fake-agent.mjs';

test('the first event makes a session with the lease of the entry and starts a turn', async t => {
  const w = workerWorld(t, {defaults: {model: 'm', instructions: 'Common.', cwd: '/w'}, chat: {instructions: 'Chat.', effort: 'low'}});
  w.put(1);
  await w.tick(199);
  assert.deepEqual(w.agent.calls, []);
  await w.tick(1);
  const [create, send] = w.agent.calls;
  assert.deepEqual([create.app, create.method, create.input.lease, create.input.title], ['codex', 'create', 'LEASE', 'k']);
  const {instructions, ...settings} = create.input.settings;
  assert.deepEqual(settings, {model: 'm', effort: 'low', cwd: '/w'});
  // Without the node an agent took `router` for it and `agent.me` for the method.
  assert.match(instructions, /the node ROUTER,[\s\S]*router\.agent\.subscriptions\.add[\s\S]*Common\.\n\nChat\.$/);
  assert.deepEqual(send.input, {session: 'S1', turn: 'new', input: '{"events":[{"from":"BOT","event":"msg","data":{"n":1},"rules":["a"]}],"reasons":{"a":"r"}}'});
  assert.deepEqual([w.store.key('k').turn, w.changes], ['T2', [['bound', 'S1']]]);
});

for (const [chat, want] of [[{app: 'claude'}, {}], [{app: 'claude', model: 'theirs'}, {model: 'theirs'}], [{app: 'codex', effort: 'low'}, {model: 'ours', effort: 'low'}], [{}, {model: 'ours', effort: 'high'}]])
  test(`a model of the defaults is for their APP, and one of the chat for that of the chat: ${JSON.stringify(chat)}`, async t => {
    const w = workerWorld(t, {defaults: {model: 'ours', effort: 'high'}, chat});
    w.store.bind('k', {app: chat.app ?? 'codex', chat});
    w.put(1);
    await w.tick();
    const [{app, input: {settings: {instructions, ...settings}}}] = w.agent.calls;
    assert.deepEqual([app, settings], [chat.app ?? 'codex', want]);
  });

test('events of one moment are one message, up to ten of one source and one batch', async t => {
  const w = workerWorld(t);
  for (let n = 1; n <= 11; n++) w.put(n);
  await w.tick();
  assert.deepEqual(w.sent(), [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]]);
  w.agent.end('S1');
  w.put(12, {source: 'CRON'});
  w.put(13, {source: 'CRON', batch: 'x'});
  await w.tick();
  assert.deepEqual(w.sent().slice(1), [[11]]);
  w.agent.end('S1'); await w.tick();
  w.agent.end('S1'); await w.tick();
  assert.deepEqual(w.sent().slice(2), [[12], [13]]);
  w.agent.end('S1'); await w.tick();
  assert.deepEqual([w.store.count('k'), w.store.find('k', null), w.session()], [0, null, 'S1']);
});

test('a record for the running turn joins it, the others wait for its end', async t => {
  const w = workerWorld(t);
  w.put(1); await w.tick();
  w.put(2); w.put(3, {steer: true}); await w.tick();
  assert.deepEqual(w.sent(), [[1], [3]]);
  assert.equal(w.agent.calls.at(-1).input.turn, 'T2');
  w.agent.end('S1'); await w.tick();
  assert.deepEqual(w.sent(), [[1], [3], [2]]);
});

test('a turn that ends before the record arrives: `absent` decides', async t => {
  const w = workerWorld(t);
  w.put(1); await w.tick();
  w.agent.fail('send', () => { w.agent.end('S1'); throw error('agent.turn_ended'); });
  w.put(2, {steer: true}); w.put(3, {steer: true, absent: 'ignore'});
  await w.tick(); await w.tick();
  assert.deepEqual(w.sent().at(-1), [2]);
  w.agent.end('S1'); await w.tick();
  assert.equal(w.store.find('k', null), null, 'the third is gone');
});

test('the end of a turn may come before the answer to send', async t => {
  const w = workerWorld(t);
  w.agent.fail('send', () => { const s = w.agent.sessions.get('S1'); s.turn = 'QUICK'; w.agent.onEvent({session: 'S1', turn: 'QUICK', state: 'working'}); w.agent.end('S1'); return {turn: 'QUICK', started: true}; });
  w.put(1); await w.tick();
  assert.deepEqual([w.store.key('k').turn, w.store.find('k', null)], [null, null]);
});

test('a turn of somebody else is waited for, a full account is asked again', async t => {
  const w = workerWorld(t);
  w.put(1); await w.tick(); w.agent.end('S1'); await w.tick();
  w.agent.sessions.get('S1').turn = 'MINE';
  w.put(2); await w.tick();
  await w.tick(30_000);
  assert.deepEqual([w.store.key('k').turn, w.sent()], ['MINE', [[1], [2]]], 'refused once, not sent again');
  w.agent.end('S1'); await w.tick();
  assert.equal(w.sent().length, 3);
  w.agent.end('S1');
  w.agent.fail('send', error('agent.busy'), 3);
  w.put(3); await w.tick();
  for (const ms of [1000, 2000, 5000]) await w.tick(ms);
  assert.deepEqual([w.sent().slice(3).length, w.store.key('k').turn !== null], [4, true]);
  assert.ok(!w.agent.inputs().at(-1).includes('repeated'), 'a refusal is no repetition');
});

test('while the account or the APP is away the queue stays; news of the agent ends the pause', async t => {
  const w = workerWorld(t);
  w.agent.fail('create', error('account_unavailable', {state: 'signed_out'}));
  w.agent.fail('create', error('pappai.app_stopped'));
  w.put(1); await w.tick();
  assert.equal(w.worker.problem.code, 'account_unavailable');
  await w.tick(1000);
  assert.deepEqual([w.worker.problem.code, w.sent()], ['pappai.app_stopped', []]);
  w.worker.retry(); await w.tick(0);
  assert.deepEqual([w.sent(), w.worker.problem], [[[1]], null]);
});

test('a session or a lease that is gone is replaced, and the event is not lost', async t => {
  const w = workerWorld(t);
  w.put(1); await w.tick(); w.agent.end('S1'); await w.tick();
  w.agent.sessions.clear();
  w.put(2); await w.tick(); await w.tick(1000);
  assert.deepEqual([w.sent(), w.session() !== 'S1', w.changes.map(c => c[0])], [[[1], [2], [2]], true, ['bound', 'rebound']]);
  w.agent.end(w.session()); await w.tick();
  w.agent.fail('send', error('lease_revoked'));
  w.put(3); await w.tick(); await w.tick(1000);
  assert.deepEqual([w.agent.renewed, w.sent().at(-1), w.agent.named('create').length], [1, [3], 3]);
});

test('a session that somebody deleted is forgotten with its turn', async t => {
  const w = workerWorld(t);
  w.put(1); await w.tick();
  w.put(2);
  w.agent.sessions.clear();
  w.worker.gone('S1'); await w.tick();
  assert.deepEqual([w.sent(), w.changes.map(c => c[0])], [[[1], [1, 2]], ['bound', 'unbound', 'rebound']]);
  assert.equal(JSON.parse(w.agent.inputs()[1]).repeated, true);
});

test('an input that is too large is halved, a single one is dropped', async t => {
  const w = workerWorld(t);
  const large = i => { if (JSON.parse(i.input).events.some(e => e.data.n === 3)) throw error('agent.input_too_large'); };
  w.agent.fail('send', large, 20);
  for (const n of [1, 2, 3, 4]) w.put(n);
  await w.tick();
  assert.deepEqual(w.sent(), [[1, 2, 3, 4], [1, 2]]);
  w.agent.end('S1'); await w.tick();
  assert.deepEqual([w.sent().slice(2), w.store.key('k').dropped], [[[3, 4], [3], [4]], 1]);
});

test('text by hand goes as it is, on its own', async t => {
  const w = workerWorld(t);
  w.put(1);
  w.store.enqueue({key: 'k', track: null, batch: null, source: 'chat', absent: 'enqueue', body: {text: 'Hello'}});
  await w.tick(); w.agent.end('S1'); await w.tick();
  assert.deepEqual(w.sent(), [[1], 'Hello']);
});

test('after a restart nothing is lost and a doubtful message is marked', async t => {
  const w = workerWorld(t);
  w.agent.fail('send', () => new Promise(() => {}));
  w.put(1); await w.tick();
  w.put(2);
  w.restart(); await w.tick();
  assert.deepEqual(w.agent.inputs().slice(1).map(i => [JSON.parse(i).repeated, JSON.parse(i).events.map(e => e.data.n)]), [[true, [1, 2]]]);
  w.agent.end('S1'); await w.tick();
  w.agent.fail('send', error('pappai.timeout'));
  w.put(3); await w.tick(); await w.tick(1000);
  assert.equal(JSON.parse(w.agent.inputs().at(-1)).repeated, true, 'no answer is doubtful too');
});

test('the end of a turn that nobody told about is found out', async t => {
  const w = workerWorld(t);
  w.put(1); await w.tick();
  w.put(2);
  w.agent.onEvent = () => {};
  w.agent.end('S1');
  await w.tick(59_000);
  assert.equal(w.sent().length, 1);
  await w.tick(1000); await w.tick();
  assert.deepEqual(w.sent(), [[1], [2]]);
  const turn = w.store.key('k').turn;
  w.agent.end('S1');
  assert.equal(w.store.key('k').turn, turn);
  w.restart(); await w.tick(0);
  assert.equal(w.store.key('k').turn, null, 'a start looks at once');
});

test('nothing of an event gets into the log', async t => {
  const w = workerWorld(t);
  w.agent.fail('send', Object.assign(error('agent.provider_error'), {message: 'SECRET'}));
  w.put('SECRET', {reason: 'SECRET'}); await w.tick(); await flush();
  assert.ok(w.logs.length && !w.logs.join().includes('SECRET'));
});

test('an agent that knows no such lease makes the router look at its leases', async t => {
  const w = workerWorld(t);
  w.agent.fail('create', error('permission_denied'));
  w.put(1); await w.tick(); await w.tick(1000);
  assert.deepEqual([w.agent.renewed, w.sent()], [1, [[1]]]);
  w.agent.end('S1'); await w.tick();
  w.agent.sessions.clear(); w.worker.gone('S1');
  w.agent.lease = null;
  w.put(2); await w.tick();
  assert.deepEqual([w.agent.renewed, w.worker.problem.code], [2, 'lease_missing']);
});

test('the events of a failed turn come again, three times at most', async t => {
  const w = workerWorld(t);
  w.put(1); await w.tick();
  for (let i = 0; i < 4; i++) { if (w.store.key('k').turn) w.agent.end('S1', 'failed'); await w.tick(60_000); }
  assert.deepEqual([w.sent(), w.agent.inputs().map(i => !!JSON.parse(i).repeated)], [[[1], [1], [1]], [false, true, true]]);
  assert.deepEqual([w.store.key('k').dropped, w.store.find('k', null)], [1, null]);
  w.put(2); await w.tick();
  w.agent.end('S1', 'interrupted'); await w.tick(60_000);
  assert.equal(w.sent().length, 4, 'a turn that a person stopped is over');
});

test('an edit while the session is being made still counts', async t => {
  const w = workerWorld(t);
  w.put(1, {track: 'a'}); w.put(2, {track: 'b'});
  w.agent.fail('create', () => {
    const {id, body} = w.store.find('k', 'a', 'BOT');
    w.store.replace(id, {...body, event: {...body.event, data: {n: 'EDITED'}}});
    w.store.remove(w.store.find('k', 'b', 'BOT').id);
  });
  await w.tick();
  assert.deepEqual(w.sent(), [['EDITED']]);
});

test('a batch is limited by its size, and halved when the provider refuses it', async t => {
  const w = workerWorld(t);
  const big = 'x'.repeat(250_000);
  for (let i = 0; i < 5; i++) w.put(big);
  await w.tick();
  assert.equal(w.sent()[0].length, 3);
  w.agent.end('S1'); await w.tick(); w.agent.end('S1'); await w.tick();
  const from = w.sent().length;
  w.agent.fail('send', error('agent.provider_error'), 2);
  for (const n of [1, 2, 3, 4]) w.put(n);
  for (const ms of [200, 1000, 2000]) await w.tick(ms);
  assert.deepEqual(w.sent().slice(from).map(b => b.length), [4, 2, 1]);
});

const marks = w => w.agent.inputs().map(i => { try { return JSON.parse(i).handoff; } catch { return i; } });
const say = (w, text) => { w.store.enqueue({key: 'k', track: null, batch: null, source: 'router', absent: 'enqueue', body: {text}}); w.worker.wake(); };
/** A key whose session was deleted by somebody after its first turn. */
const deleted = async t => { const w = workerWorld(t); w.put(1); await w.tick(); w.agent.end('S1'); await w.tick(); w.agent.sessions.clear(); w.worker.gone('S1'); await w.tick(); return w; };

test('the session after one that somebody deleted is told once that the history is lost', async t => {
  const w = await deleted(t);
  w.put(2); await w.tick();
  w.agent.end(w.session()); w.put(3); await w.tick();
  assert.deepEqual([marks(w), w.sent()], [[undefined, null, undefined], [[1], [2], [3]]]);
});

test('a lost history is told also when nobody told the router about it, and after a restart', async t => {
  const w = workerWorld(t);
  w.put(1); await w.tick(); w.agent.end('S1'); await w.tick();
  w.agent.sessions.clear();
  w.agent.fail('create', error('account_unavailable'));
  w.put(2); await w.tick(); await w.tick(1000);
  assert.equal(w.session(), null);
  w.restart(); await w.tick();
  assert.deepEqual([w.sent().at(-1), marks(w).at(-1)], [[2], null]);
});

test('a text of the owner goes as it is, and the next event tells about the lost history', async t => {
  const w = await deleted(t);
  say(w, 'Hi'); await w.tick();
  w.agent.end(w.session()); w.put(2); await w.tick();
  assert.deepEqual(marks(w), [undefined, 'Hi', null]);
});

test('a session that is deleted while it gets the message does not take the mark with it', async t => {
  const w = await deleted(t);
  w.agent.fail('send', () => { w.agent.sessions.clear(); w.worker.gone(w.session()); return {turn: 'T', started: true}; });
  w.put(2); await w.tick();
  w.put(3); await w.tick();
  assert.equal(marks(w).at(-1), null);
});

test('a key that its owner clears starts from nothing', async t => {
  const w = await deleted(t);
  await Promise.all([w.worker.clear({}), w.tick()]);
  w.put(2); await w.tick();
  w.agent.end(w.session()); await w.tick();
  await Promise.all([w.worker.clear({}), w.tick()]);
  w.put(3); await w.tick();
  assert.deepEqual(marks(w), [undefined, undefined, undefined]);
});

test('a summary takes the place of the mark', async t => {
  const w = await deleted(t);
  say(w, 'Hi'); await w.tick();
  w.agent.end(w.session()); await w.tick();
  const done = w.worker.clear({handoff: true}); await w.tick();
  w.agent.end(w.store.key('k').next); await w.tick(); await done;
  w.put(2); await w.tick();
  assert.deepEqual(marks(w), [undefined, 'Hi', 'SUMMARY', undefined]);
});

test('while a person has the session open in a terminal its events wait, and go when it is closed', async t => {
  const w = workerWorld(t);
  w.put(1); await w.tick(); w.agent.end('S1'); await w.tick();
  w.agent.sessions.get('S1').window = true;
  w.put(2); await w.tick();
  const calls = w.agent.calls.length;
  assert.deepEqual([w.worker.problem.code, w.store.count('k'), w.session()], ['agent.session_in_use', 1, 'S1']);
  w.worker.updated('S1');
  await w.tick(0);
  assert.equal(w.agent.calls.length, calls + 1, 'it is still open');
  w.agent.sessions.get('S1').window = false;
  w.worker.updated('other');
  await w.tick(0);
  assert.equal(w.agent.calls.length, calls + 1);
  w.worker.updated('S1');
  await w.tick(0);
  assert.deepEqual([w.worker.problem, w.sent().at(-1), w.store.count('k')], [null, [2], 0]);
  assert.ok(!w.agent.inputs().at(-1).includes('repeated'));
});

test('without news of the end of a window the key asks again', async t => {
  const w = workerWorld(t);
  w.put(1); await w.tick(); w.agent.end('S1'); await w.tick();
  w.agent.sessions.get('S1').window = true;
  w.put(2); await w.tick();
  w.agent.sessions.get('S1').window = false;
  await w.tick(1000);
  assert.deepEqual([w.sent(), w.worker.problem], [[[1], [2], [2]], null], 'refused once');
});

test('a session that is open in a terminal is neither renewed, compacted nor switched', async t => {
  const w = workerWorld(t, {defaults: {rotate: {maxTokens: 5}}});
  w.put(1); await w.tick();
  w.agent.sessions.get('S1').window = true;
  w.agent.end('S1'); await w.tick();
  assert.deepEqual([w.worker.problem.code, w.agent.named('handoff').length, w.session()], ['agent.session_in_use', 0, 'S1']);
  await assert.rejects(w.worker.switchTo('claude'), {code: 'agent.session_in_use'});
  assert.ok(w.agent.sessions.has('S1'));
  w.agent.sessions.get('S1').window = false;
  w.worker.updated('S1'); await w.tick(0); await w.tick(0);
  assert.equal(w.agent.named('handoff').length, 1);
});
