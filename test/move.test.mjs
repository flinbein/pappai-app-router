// router.sessions.switch: a session goes to another APP as whole as it can.
import assert from 'node:assert/strict';
import test from 'node:test';
import { error, flush, workerWorld } from './fake-agent.mjs';

/** A key whose session S1 has done its work and can go over in these formats. */
async function moving(t, formats, options) {
  const w = workerWorld(t, options);
  w.put(1); await w.tick();
  w.agent.end('S1'); await w.tick(0);
  w.agent.formats = formats;
  return w;
}
const next = w => w.store.key('k').next;
const end = async (w, session, status, reason) => { w.agent.end(session, status, reason); await w.tick(0); };
const last = w => JSON.parse(w.agent.inputs().at(-1));
const tried = w => w.agent.named('move').map(c => c.input.format);

test('a session goes over whole, and the old one is deleted when the new one has answered', async t => {
  const w = await moving(t, ['full', 'history']), done = w.worker.switchTo('claude');
  await w.tick(0);
  const made = next(w), {input, app} = w.agent.named('move')[0];
  assert.deepEqual([app, input.from, input.session, input.format, input.lease, input.title], ['claude', 'codex', 'S1', 'codex/openai', 'LEASE', 'k']);
  assert.match(input.settings.instructions, /router\.agent\.me/);
  assert.deepEqual([w.session(), w.agent.sessions.has('S1'), last(w)], ['S1', true, {moved: 'full'}]);
  await end(w, made);
  assert.deepEqual(await done, {transfer: 'full'});
  await w.tidy();
  assert.deepEqual([w.store.key('k').app, w.session(), next(w), w.agent.sessions.has('S1'), w.agent.named('handoff').length], ['claude', made, null, false, 0]);
});

test('without a common format of their own only the history goes', async t => {
  const w = await moving(t, ['history']), done = w.worker.switchTo('claude');
  await w.tick(0);
  assert.deepEqual([tried(w), last(w)], [['history'], {moved: 'history'}]);
  await end(w, next(w));
  assert.deepEqual(await done, {transfer: 'history'});
});

test('what the new APP refuses goes with less', async t => {
  const w = await moving(t, ['full', 'history']);
  w.agent.fail('move', error('invalid_package'));
  const done = w.worker.switchTo('claude');
  await w.tick(0);
  assert.deepEqual(tried(w), ['codex/openai', 'history']);
  const second = next(w);
  await end(w, second, 'failed', 'Your input exceeds the context window of this model.');
  await w.tidy();
  assert.equal(w.agent.sessions.has(second), false, 'the one that did not answer is gone');
  assert.deepEqual(last(w), {handoff: 'SUMMARY'});
  await end(w, next(w));
  assert.deepEqual(await done, {transfer: 'handoff'});
  assert.deepEqual(w.logs, ['a session did not move whole: invalid_package', 'a session did not move with its history: not_taken']);
});

test('an entry may allow less', async t => {
  const config = {codex: {node: 'PROFILE'}, claude: {node: 'OTHER', transfer: 'history'}};
  const w = await moving(t, ['full', 'history'], {apps: config}), done = w.worker.switchTo('claude');
  await w.tick(0);
  assert.deepEqual(tried(w), ['history']);
  await end(w, next(w)); await done;
});

test('a summary is enough: nobody asks what could go over', async t => {
  const w = await moving(t, ['full', 'history'], {apps: {codex: {node: 'PROFILE'}, claude: {node: 'OTHER', transfer: 'handoff'}}}), done = w.worker.switchTo('claude');
  await w.tick(0);
  assert.deepEqual([w.agent.named('offer').length, w.agent.named('move').length, last(w)], [0, 0, {handoff: 'SUMMARY'}]);
  await end(w, next(w)); await done;
});

for (const code of ['pappai.not_found', 'pappai.permission_denied', 'not_supported']) test(`an APP that cannot give its sessions away (${code}) gives a summary`, async t => {
  const w = await moving(t, ['full']);
  w.agent.fail('offer', error(code));
  const done = w.worker.switchTo('claude');
  await w.tick(0);
  assert.deepEqual(last(w), {handoff: 'SUMMARY'});
  await end(w, next(w)); await done;
});

test('a session over the limits of the new entry would be replaced at once: it gives a summary', async t => {
  const apps = {codex: {node: 'PROFILE'}, claude: {node: 'OTHER', rotate: {maxTokens: 500, maxSize: '1MB'}}};
  for (const [state, format] of [[{tokens: 500}, 'handoff'], [{size: 1e6}, 'handoff'], [{tokens: 499, size: 999_999}, 'full']]) await t.test(format, async t => {
    const w = await moving(t, ['full', 'history'], {apps});
    Object.assign(w.agent.state, state);
    const done = w.worker.switchTo('claude');
    await w.tick(0);
    await end(w, next(w));
    assert.deepEqual(await done, {transfer: format});
  });
});

test('an APP that is only away keeps the key where it is', async t => {
  for (const method of ['offer', 'move']) for (const code of ['account_unavailable', 'pappai.app_stopped', 'closed', 'agent.provider_restarted']) await t.test(`${method} ${code}`, async t => {
    const w = await moving(t, ['full', 'history']);
    w.agent.fail(method, error(code));
    await assert.rejects(w.worker.switchTo('claude', {model: 'opus'}), {code});
    assert.deepEqual([w.store.key('k').app, w.session(), next(w), w.store.key('k').chat, w.agent.named('handoff').length], ['codex', 'S1', null, {}, 0]);
  });
});

test('a command that deletes the key ends the move and leaves no session', async t => {
  const w = await moving(t, ['full', 'history']), arrived = Promise.withResolvers();
  let stopped = false;
  // The answer comes although the call was ended.
  w.agent.during = signal => { signal.addEventListener('abort', () => { stopped = true; }); return arrived.promise; };
  const done = w.worker.switchTo('claude'), lost = assert.rejects(done, {code: 'superseded'});
  await w.tick(0);
  const removed = w.worker.remove();
  await flush();
  assert.ok(stopped);
  arrived.resolve();
  await Promise.all([lost, removed]); await w.tidy();
  assert.deepEqual([w.store.key('k'), w.agent.sessions.size, tried(w).length], [null, 0, 1]);
});

test('a move that takes too long ends, and the key stays', async t => {
  const w = await moving(t, ['full', 'history']);
  w.agent.during = signal => new Promise((_, no) => signal.addEventListener('abort', () => no(error('closed'))));
  const done = assert.rejects(w.worker.switchTo('claude'), {code: 'handoff_timeout'});
  await w.tick(0); await w.tick(10 * 60_000);
  await done;
  assert.deepEqual([w.session(), next(w), tried(w).length], ['S1', null, 1]);
});

test('a router that stops in the middle goes on with the old session', async t => {
  const w = await moving(t, ['full']), done = assert.rejects(w.worker.switchTo('claude'), {code: 'router_stopped'});
  await w.tick(0);
  const made = next(w);
  assert.ok(made);
  w.restart();
  await done; await w.tick(0); await w.tidy();
  assert.deepEqual([w.store.key('k').app, w.session(), next(w), w.agent.sessions.has(made)], ['codex', 'S1', null, false]);
  w.put(2); await w.tick();
  assert.deepEqual(w.agent.named('send').at(-1).input.session, 'S1');
});

test('what comes during a move goes to the new session, once', async t => {
  const w = await moving(t, ['full']), done = w.worker.switchTo('claude');
  await w.tick(0);
  const made = next(w);
  w.put(2); await w.tick(); w.put(3); await w.tick();
  await end(w, made); await done; await w.tick();
  assert.deepEqual(w.agent.named('send').filter(c => c.input.session === made).map(c => c.input.input).slice(1).flatMap(i => JSON.parse(i).events.map(e => e.data.n)), [2, 3]);
});

test('subscriptions that the new lease does not allow are named and deleted', async t => {
  const w = await moving(t, ['full']);
  w.store.addSubscription('k', {node: 'CRON', events: 'daily', reason: 'R', track: null});
  w.denied.add('claude:daily');
  const done = w.worker.switchTo('claude');
  await w.tick(0);
  assert.deepEqual(last(w), {moved: 'full', dropped: [{node: 'CRON', events: 'daily', reason: 'R'}]});
  await end(w, next(w)); await done;
  assert.deepEqual(w.store.subscriptions('k'), []);
});

test('a session that is replaced because it is full gives a summary', async t => {
  const w = await moving(t, ['full', 'history']);
  w.agent.state.tokens = 900;
  w.put(2); await w.tick(); await end(w, 'S1');
  assert.deepEqual([last(w), w.agent.named('offer').length], [{handoff: 'SUMMARY'}, 0]);
});

// ---- The model

test('a model comes with the move and stays with the key', async t => {
  const w = await moving(t, ['history'], {chat: {model: 'gpt', effort: 'high', cwd: '/x'}}), done = w.worker.switchTo('claude', {model: 'opus'});
  await w.tick(0);
  const {settings} = w.agent.named('move')[0].input;
  assert.deepEqual([settings.model, settings.effort, settings.cwd], ['opus', undefined, '/x']);
  await end(w, next(w)); await done;
  assert.deepEqual(w.store.key('k').chat, {cwd: '/x', app: 'claude', model: 'opus'});
  const renewed = w.worker.clear({handoff: true});
  await w.tick(0); await end(w, next(w)); await renewed;
  assert.equal(w.agent.sessions.get(w.session()).settings.model, 'opus');
});

test('without a model the key keeps its own for the way back', async t => {
  const w = await moving(t, ['history'], {chat: {model: 'gpt', effort: 'high'}});
  for (const [app, model] of [['claude', undefined], ['codex', 'gpt']]) {
    const done = w.worker.switchTo(app);
    await w.tick(0);
    assert.equal(w.agent.named('move').at(-1).input.settings.model, model);
    await end(w, next(w)); await done;
  }
});

test('another model in the same APP changes only the model', async t => {
  const w = await moving(t, ['full'], {chat: {effort: 'high'}});
  w.agent.fail('settings.set', error('agent.session_in_use'));
  await assert.rejects(w.worker.switchTo('codex', {model: 'nope'}), {code: 'agent.session_in_use'});
  assert.deepEqual(w.store.key('k').chat, {effort: 'high'});
  assert.deepEqual(await w.worker.switchTo('codex', {model: 'luna'}), {});
  assert.deepEqual([w.session(), w.agent.sessions.get('S1').settings.model, w.store.key('k').chat], ['S1', 'luna', {effort: 'high', app: 'codex', model: 'luna'}]);
  assert.deepEqual([w.agent.named('move').length, w.agent.named('handoff').length], [0, 0]);
});

test('a key without a session takes the APP and the model for the next one', async t => {
  const w = workerWorld(t);
  assert.deepEqual(await w.worker.switchTo('claude', {model: 'opus'}), {});
  w.put(1); await w.tick();
  const made = w.agent.sessions.get(w.session());
  assert.deepEqual([made.app, made.settings.model], ['claude', 'opus']);
});

// ---- A turn that fails says little about the session

test('a service turn that fails once is asked again in the same session', async t => {
  const w = await moving(t, ['full', 'history']), done = w.worker.switchTo('claude');
  await w.tick(0);
  const made = next(w);
  await end(w, made, 'failed', 'The application restarted during the turn');
  assert.deepEqual([next(w), w.agent.sessions.has('S1')], [made, true]);
  await w.tick(10_000);
  await end(w, made);
  assert.deepEqual(await done, {transfer: 'full'});
  assert.deepEqual([w.session(), tried(w).length, w.agent.named('send').filter(c => c.input.session === made).length], [made, 1, 2]);
});

test('a service turn that goes on failing ends the move, and nothing is lost', async t => {
  const w = await moving(t, ['full', 'history']), done = assert.rejects(w.worker.switchTo('claude'), e => e.code === 'move_failed' && /overloaded/.test(e.message));
  await w.tick(0);
  const made = next(w);
  for (const pause of [10_000, 60_000, 0]) { await end(w, made, 'failed', 'The provider is overloaded'); await w.tick(pause); }
  await done; await w.tidy();
  assert.deepEqual([w.store.key('k').app, w.session(), next(w), w.agent.sessions.has(made), w.agent.named('handoff').length], ['codex', 'S1', null, false, 0]);
  w.put(2); await w.tick();
  assert.equal(w.agent.named('send').at(-1).input.session, 'S1');
});

test('a delete does not wait for the pause before the next try', async t => {
  const w = await moving(t, ['full']), done = assert.rejects(w.worker.switchTo('claude'), {code: 'superseded'});
  await w.tick(0);
  await end(w, next(w), 'failed', 'busy');
  await Promise.all([w.worker.remove(), done]); await w.tidy();
  assert.equal(w.agent.sessions.size, 0);
});

test('a delete does not wait for the first answer of the old agent', async t => {
  const w = await moving(t, ['full']), held = Promise.withResolvers();
  w.agent.fail('get', () => held.promise);
  const done = assert.rejects(w.worker.switchTo('claude'), {code: 'superseded'});
  await flush();
  await Promise.all([w.worker.remove(), done]);
  held.resolve(); await w.tidy();
  assert.deepEqual([w.agent.sessions.size, tried(w).length], [0, 0]);
});

test('an earlier loss is still told after a move', async t => {
  const w = await moving(t, ['full']);
  w.store.bind('k', {lost: 1});
  const done = w.worker.switchTo('claude');
  await w.tick(0); await end(w, next(w)); await done;
  w.put(2); await w.tick();
  assert.equal(last(w).handoff, null);
  assert.equal(w.store.key('k').lost, 0);
});
