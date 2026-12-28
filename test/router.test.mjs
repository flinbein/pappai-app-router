import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConfigStore } from '@flinbein/pappai-agent-kit/config';
import { validateRouterConfig } from '../src/config.mjs';
import { manifest } from '../src/manifest.mjs';
import { createRouter } from '../src/router.mjs';
import { Store } from '../src/store.mjs';
import { error, fakeAgent, flush } from './fake-agent.mjs';

const rule = {id: 'new', node: 'BOT', events: 'msg.new', key: 'tg:{{data.chat}}', reason: 'A message.'};
const CONFIG = {apps: {codex: {node: 'PROFILE', lease: {rpc: [{node: 'BOT', methods: 'msg.send'}]}}, claude: {node: 'OTHER'}}, defaults: {app: 'codex'}, rules: [rule]};

async function setup(t, config = CONFIG, before = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'router-')), store = new Store(join(dir, 'r.sqlite')), agent = fakeAgent();
  const published = [], subscribed = [], denied = new Set(), leases = new Map(), state = {refuse: null};
  const apps = {PROFILE: 'codex', OTHER: 'claude'};
  const runtime = {
    async call(node, method, input = {}) {
      if (method === '$.new.lease') { const id = `L${leases.size + 1}`; leases.set(id, {suspended: false}); return {id}; }
      if (method === '$.lease.get') { if (!leases.has(node)) throw error('pappai.not_found'); return leases.get(node); }
      if (method === 'agent.status') return {account: {state: 'ok', email: 'x@example.com'}};
      if (method.startsWith('$.')) return {};
      return agent.call(apps[node], method, input);
    },
    check: async (a, {as, mode} = {}) => { const no = denied.has([as ?? 'ROUTER', a.type, a.node, a.method ?? a.event ?? ''].join(' ').trim()); return mode ? (no ? 'denied' : 'allowed') : !no; },
    subscribe: async list => { if (state.refuse?.(list)) throw error('pappai.invalid_input'); subscribed.push(list.map(s => s.id)); },
    publish: async (event, data) => { published.push([event, data]); },
  };
  const configs = new ConfigStore(join(dir, 'config.json'), {validate: validateRouterConfig});
  if (config) await configs.set({config});
  const logs = [], router = createRouter({runtime, self: 'ROUTER', config: configs, store, log: m => logs.push(m)});
  const event = (name, from, data, ids) => router.onEvent({name, from, data, subscriptionIds: ids});
  agent.onEvent = d => { for (const app of ['codex', 'claude']) event('agent.session.turn', 'PROFILE', d, [`app:${app}`]); };
  t.after(() => { router.stop(); store.close(); rmSync(dir, {recursive: true, force: true}); });
  before({store, state, event, agent, runtime});
  await router.listen();
  await router.start();
  const call = (method, input = {}, ctx = {}) => Promise.resolve().then(() => router.methods[method](input, {call: {from: 'OWNER', ...ctx}}));
  const message = async chat => { event('msg.new', 'BOT', {chat}, ['rule:new']); await new Promise(r => setTimeout(r, 230)); await flush(); };
  const as = (session, lease = 'L1') => ({lease, tag: {session}});
  return {router, store, agent, published, subscribed, denied, leases, state, configs, call, event, message, as, logs};
}

test('the manifest declares every method that the router serves', async t => {
  const {router} = await setup(t);
  const {features, handlers} = manifest('/pkg', '/node');
  assert.deepEqual(Object.keys(router.methods).sort(), Object.entries(features).filter(([, f]) => f.type === 'method').map(([n]) => n).sort());
  assert.deepEqual([handlers.main.persistent, handlers.main.autorun, features['router.sessions.changed'].type], [true, true, 'event']);
});

test('an event reaches the agent, and the owner sees the session', async t => {
  const w = await setup(t);
  await w.message(5);
  const {sessions} = await w.call('router.sessions.list');
  assert.deepEqual(sessions.map(({key, app, session, turn, usage, size, queued}) => ({key, app, session, turn, usage, size, queued})),
    [{key: 'tg:5', app: 'codex', session: 'S1', turn: 'T2', usage: {tokens: 10, window: 1000}, size: 10, queued: 0}]);
  assert.deepEqual(w.published, [['router.sessions.changed', {key: 'tg:5', change: 'bound', app: 'codex', session: 'S1'}]]);
  assert.equal((await w.call('router.sessions.get', {key: 'tg:5'})).session, 'S1');
  await assert.rejects(w.call('router.sessions.get', {key: 'no'}), {code: 'key_not_found'});
});

test('an agent finds its key by its lease and session only', async t => {
  const w = await setup(t);
  await w.message(5);
  assert.deepEqual(await w.call('router.agent.me', {}, w.as('S1')), {key: 'tg:5', app: 'codex', session: 'S1', rules: [{id: 'new', reason: 'A message.'}], subscriptions: [],
    context: {tokens: 10, limit: 800, window: 1000}, size: {used: '0MB', limit: '50MB'}, age: {used: '0m', limit: '7d'}, renew: 'disabled'});
  for (const ctx of [{}, {lease: 'L1'}, w.as('S1', 'L2'), w.as('S1', 'FOREIGN'), w.as('S9')]) await assert.rejects(w.call('router.agent.me', {}, ctx), {code: 'permission_denied'}, JSON.stringify(ctx));
});

test('an agent may renew its session when its entry allows it and a limit is near', async t => {
  const w = await setup(t), me = w.as('S1');
  await w.message(5);
  const renew = () => w.call('router.agent.renew', {}, me);
  await assert.rejects(renew(), {code: 'renew_not_allowed'});
  const c = structuredClone(w.configs.get().config);
  c.apps.codex.rotate = {maxSize: '100MB', renewFrom: 0.5};
  await w.call('router.config.set', {config: c});
  assert.equal((await w.call('router.agent.me', {}, me)).renew, 'not_due');
  await assert.rejects(renew(), {code: 'renew_not_due', data: {tokens: 10, limit: 800, renewFrom: 0.5}});
  w.agent.state.size = 52e6;
  const before = await w.call('router.agent.me', {}, me);
  assert.deepEqual([before.renew, before.size], ['available', {used: '52MB', limit: '100MB'}]);
  assert.deepEqual([await renew(), (await w.call('router.agent.me', {}, me)).renew, w.agent.named('handoff').length], [{when: 'after this turn'}, 'asked', 0]);
  w.agent.end('S1'); await flush();
  assert.equal(w.agent.named('handoff').length, 1);
  const {next} = w.store.key('tg:5');
  for (const method of ['renew', 'compact']) await assert.rejects(w.call(`router.agent.${method}`, {}, w.as(next)), {code: 'session_not_ready'});
  assert.equal((await w.call('router.agent.me', {}, w.as(next))).session, next);
});

test('every agent may have its context compacted', async t => {
  const w = await setup(t);
  await w.message(5);
  await assert.rejects(w.call('router.agent.compact', {}, {lease: 'L1'}), {code: 'permission_denied'});
  assert.deepEqual(await w.call('router.agent.compact', {}, w.as('S1')), {when: 'after this turn'});
  w.agent.end('S1'); await flush();
  assert.equal(w.agent.named('compact').length, 1);
});

test('an agent whose APP does not say how full the session is still finds its key', async t => {
  const w = await setup(t);
  await w.message(5);
  w.agent.fail('get', Object.assign(new Error('away'), {code: 'account_unavailable'}));
  const me = await w.call('router.agent.me', {}, w.as('S1'));
  assert.deepEqual([me.key, me.context, me.size, me.renew], ['tg:5', undefined, undefined, 'disabled']);
});

test('an agent subscribes within the rights of its lease', async t => {
  const w = await setup(t);
  await w.message(5); await w.message(6);
  const me = w.as('S1'), other = w.as([...w.agent.sessions.keys()][1]);
  const {id} = await w.call('router.agent.subscriptions.add', {node: 'CRON', events: 'daily', reason: 'Every day.'}, me);
  assert.ok(w.subscribed.at(-1).includes(`sub:${id}`));
  assert.deepEqual((await w.call('router.agent.subscriptions.list', {}, me)).subscriptions, [{id, node: 'CRON', events: 'daily', reason: 'Every day.'}]);
  assert.deepEqual((await w.call('router.agent.subscriptions.list', {}, other)).subscriptions, []);
  await assert.rejects(w.call('router.agent.subscriptions.delete', {id}, other), {code: 'subscription_not_found'});
  w.denied.add('L1 event CRON secret'); w.denied.add('ROUTER event CRON mine');
  await assert.rejects(w.call('router.agent.subscriptions.add', {node: 'CRON', events: {secret: true}}, me), {code: 'permission_denied'});
  await assert.rejects(w.call('router.agent.subscriptions.add', {node: 'CRON', events: ['daily', 'mine']}, me), {code: 'permission_denied'});
  w.state.refuse = list => list.some(s => s.events === 'bad');
  await assert.rejects(w.call('router.agent.subscriptions.add', {node: 'CRON', events: 'bad'}, me), {code: 'invalid_input'});
  await assert.rejects(w.call('router.agent.subscriptions.add', {node: 'CRON', events: 'x', track: {absent: 'steer'}}, me), {code: 'invalid_input'});
  assert.equal(w.store.subscriptions('tg:5').length, 1);
  await w.call('router.agent.subscriptions.delete', {id}, me);
  assert.ok(!w.subscribed.at(-1).includes(`sub:${id}`));
  for (let i = 0; i < 50; i++) w.store.addSubscription('tg:5', {node: 'CRON', events: 'daily'});
  await assert.rejects(w.call('router.agent.subscriptions.add', {node: 'CRON', events: 'daily'}, me), {code: 'too_many_subscriptions'});
});

test('a configuration is taken whole or not at all', async t => {
  const w = await setup(t, null);
  assert.deepEqual(w.subscribed, [[]]);
  w.denied.add('ROUTER lease PROFILE'); w.denied.add('ROUTER event BOT msg.new');
  await assert.rejects(w.call('router.config.set', {config: CONFIG, strict: true}), {code: 'invalid_config'});
  assert.equal((await w.call('router.config.get')).version, 0);
  const {version, warnings} = await w.call('router.config.set', {config: CONFIG, baseVersion: 0});
  assert.equal(version, 1);
  assert.deepEqual(warnings.map(x => [x.field, x.code]), [['/apps/codex', 'permission_denied'], ['/rules/0', 'permission_denied']]);
  assert.match(warnings[1].hint, /\{"node":"BOT","events":"msg.new"\}/);
  assert.deepEqual(w.subscribed.at(-1), ['rule:new', 'app:codex', 'app:claude']);
  w.state.refuse = list => list.some(s => s.id === 'rule:broken');
  const broken = {...CONFIG, rules: [{...rule, id: 'broken'}]};
  await assert.rejects(w.call('router.config.set', {config: broken}), {code: 'invalid_config'});
  await assert.rejects(w.call('router.config.set', {config: {...CONFIG, rules: []}, baseVersion: 0}), {code: 'version_conflict'});
  assert.deepEqual([(await w.call('router.config.get')).config.rules[0].id, w.subscribed.at(-1)], ['new', ['rule:new', 'app:codex', 'app:claude']]);
  await w.message(1);
  await assert.rejects(w.call('router.config.set', {config: {...CONFIG, apps: {...CONFIG.apps, codex: {node: 'OTHER'}}}}), {code: 'app_in_use'});
});

test('a method with a schema is checked too', async t => {
  const w = await setup(t);
  w.denied.add('ROUTER call BOT msg.send');
  const {warnings} = await w.call('router.config.set', {config: {...CONFIG, apps: {...CONFIG.apps, codex: {node: 'PROFILE', lease: {rpc: [{node: 'BOT', methods: {'msg.send': {type: 'object'}}}]}}}}});
  assert.deepEqual(warnings.map(x => x.field), ['/apps/codex/lease/rpc/0']);
});

test('the status names what does not work', async t => {
  const w = await setup(t);
  let s = await w.call('router.status');
  assert.deepEqual([s.apps.codex, s.sessions, s.warnings, s.configVersion], [{node: 'PROFILE', lease: 'L1', state: 'ok', account: 'ok'}, {total: 0, waiting: [], dropped: 0, undeleted: 0}, [], 1]);
  assert.ok(!JSON.stringify(s).includes('example.com'));
  w.leases.get('L1').suspended = true;
  w.denied.add('ROUTER call PROFILE agent.session.send'); w.denied.add('ROUTER call BOT msg.send');
  w.agent.fail('create', error('account_unavailable'));
  await w.message(5);
  s = await w.call('router.status');
  assert.deepEqual([s.apps.codex.state, s.sessions.waiting.map(x => [x.key, x.code, x.queued])], ['suspended', [['tg:5', 'account_unavailable', 1]]]);
  assert.deepEqual(s.warnings.map(x => x.field), ['/apps/codex', '/apps/codex/lease/rpc/0']);
});

test('a message sent while the router still starts is not taken for one that was left behind', async t => {
  let release;
  const w = await setup(t, CONFIG, ({runtime, event, store}) => {
    const {call} = runtime;
    // The first lease takes long; an event comes and its message is on the way.
    runtime.call = async (node, method, input) => {
      if (method === '$.new.lease' && !release) { release = true; store.enqueue({key: 'tg:7', track: null, batch: null, source: 'BOT', absent: 'enqueue', body: {event: {from: 'BOT', name: 'msg.new', data: {chat: 7}}, rules: ['new'], reasons: {}}}); store.bind('tg:7', {app: 'codex', session: null}); store.mark([1], {state: 'sending'}); }
      return call(node, method, input);
    };
  });
  await flush();
  assert.equal(w.store.sending('tg:7').length, 1, 'only records of an earlier process go back');
});

test('a start without subscriptions is a warning', async t => {
  const w = await setup(t, CONFIG, ({state}) => { state.refuse = () => true; });
  assert.deepEqual((await w.call('router.status')).warnings, [{field: '/rules', code: 'invalid_input', hint: 'The router receives no events: pappai.invalid_input'}]);
  w.state.refuse = null;
  await w.call('router.config.set', {config: CONFIG});
  assert.deepEqual((await w.call('router.status')).warnings, []);
});

test('news of an agent end the pause of its keys', async t => {
  const w = await setup(t);
  w.agent.fail('create', error('account_unavailable'));
  await w.message(5);
  assert.equal(w.agent.sessions.size, 0);
  w.event('agent.status.changed', 'PROFILE', {}, ['app:codex']);
  await flush();
  assert.equal(w.agent.sessions.size, 1);
  w.agent.sessions.clear();
  w.event('agent.sessions.changed', 'PROFILE', {session: 'S1', change: 'deleted'}, ['app:codex']);
  assert.equal(w.store.key('tg:5').session, null);
});

test('the owner writes to a key by hand', async t => {
  const w = await setup(t);
  await assert.rejects(w.call('router.chat.send', {key: 'mine', text: 'Hi', chat: {app: 'nope'}}), {code: 'invalid_input'});
  assert.deepEqual(await w.call('router.chat.send', {key: 'mine', text: 'Hi', chat: {app: 'claude', cwd: '/w'}}), {key: 'mine', queued: 1});
  await new Promise(r => setTimeout(r, 230)); await flush();
  assert.deepEqual([w.agent.inputs(), w.agent.sessions.get('S1').app, w.agent.sessions.get('S1').settings.cwd], [['Hi'], 'claude', '/w']);
  await w.call('router.chat.send', {key: 'mine', text: 'And'});
  await new Promise(r => setTimeout(r, 230)); await flush();
  assert.deepEqual(w.agent.calls.at(-1).input, {session: 'S1', turn: 'T2', input: 'And'}, 'it joins the running turn');
});

test('commands of the owner change the subscriptions too', async t => {
  const w = await setup(t);
  await w.message(5);
  const {id} = await w.call('router.agent.subscriptions.add', {node: 'CRON', events: 'daily'}, w.as('S1'));
  await assert.rejects(w.call('router.sessions.switch', {key: 'tg:5', app: 'nope'}), {code: 'app_not_found'});
  for (const m of ['clear', 'delete']) await assert.rejects(w.call(`router.sessions.${m}`, {key: 'nope'}), {code: 'key_not_found'});
  await w.call('router.sessions.clear', {key: 'tg:5'});
  assert.ok(!w.subscribed.at(-1).includes(`sub:${id}`));
  await w.message(5);
  await w.call('router.sessions.delete', {key: 'tg:5'}); await flush();
  assert.deepEqual([(await w.call('router.sessions.list')).sessions, w.agent.sessions.size], [[], 0]);
  await w.message(5);
  assert.equal(w.agent.sessions.size, 1, 'the key can come back');
});

test('the owner reads the history of a key in pages', async t => {
  const w = await setup(t);
  await w.message(5);
  w.agent.sessions.get('S1').items = ['a', 'b', 'c'].map(id => ({id, kind: 'message', role: 'user', text: id}));
  const last = await w.call('router.sessions.history', {key: 'tg:5', limit: 2});
  assert.deepEqual([last.session, last.items.map(i => i.id), last.before], ['S1', ['b', 'c'], '1']);
  assert.deepEqual((await w.call('router.sessions.history', {key: 'tg:5', from: last.before})).items.map(i => i.id), ['a']);
  await assert.rejects(w.call('router.sessions.history', {key: 'no'}), {code: 'key_not_found'});
  w.store.bind('empty', {app: 'codex', chat: {}});
  assert.deepEqual(await w.call('router.sessions.history', {key: 'empty'}), {session: null, items: [], turns: {}, before: null, after: null});
});

test('the owner interrupts a turn, and its events do not come again', async t => {
  const w = await setup(t);
  await w.message(5);
  assert.deepEqual(await w.call('router.sessions.interrupt', {key: 'tg:5'}), {interrupted: true});
  await flush();
  const s = await w.call('router.sessions.get', {key: 'tg:5'});
  assert.deepEqual([s.turn, s.queued, w.agent.inputs().length], [null, 0, 1]);
  assert.deepEqual(await w.call('router.sessions.interrupt', {key: 'tg:5'}), {interrupted: false});
  await assert.rejects(w.call('router.sessions.interrupt', {key: 'no'}), {code: 'key_not_found'});
});

test('the owner lists the subscriptions of agents and deletes one', async t => {
  const w = await setup(t);
  for (const chat of [5, 6]) await w.message(chat);
  await w.call('router.agent.subscriptions.add', {node: 'CRON', events: 'daily', reason: 'digest'}, w.as('S1'));
  for (const events of ['weekly', 'hourly']) await w.call('router.agent.subscriptions.add', {node: 'CRON', events}, w.as(w.store.key('tg:6').session));
  const page = await w.call('router.sessions.subscriptions.list', {limit: 2});
  assert.deepEqual(page.subscriptions.map(({key, app, node, events, reason}) => ({key, app, node, events, reason})), [
    {key: 'tg:5', app: 'codex', node: 'CRON', events: 'daily', reason: 'digest'}, {key: 'tg:6', app: 'codex', node: 'CRON', events: 'weekly', reason: undefined}]);
  assert.deepEqual((await w.call('router.sessions.subscriptions.list', {cursor: page.cursor})).subscriptions.map(s => s.events), ['hourly']);
  const {subscriptions: [one]} = await w.call('router.sessions.subscriptions.list', {key: 'tg:5'});
  await assert.rejects(w.call('router.sessions.subscriptions.delete', {key: 'tg:6', id: one.id}), {code: 'subscription_not_found'});
  assert.deepEqual(await w.call('router.sessions.subscriptions.delete', {key: 'tg:5', id: one.id}), {});
  assert.deepEqual([(await w.call('router.sessions.subscriptions.list', {key: 'tg:5'})).subscriptions, w.subscribed.at(-1).includes(`sub:${one.id}`)], [[], false]);
  await assert.rejects(w.call('router.sessions.subscriptions.list', {cursor: 'x'}), {code: 'invalid_cursor'});
});

test('a key tells the age of its session and that its history is lost', async t => {
  const w = await setup(t);
  await w.message(5);
  const [s] = (await w.call('router.sessions.list')).sessions;
  assert.deepEqual([typeof s.createdAt, 'lost' in s, 'renewing' in s], ['number', false, false]);
  w.event('agent.sessions.changed', 'PROFILE', {session: 'S1', change: 'deleted'}, ['app:codex']);
  assert.equal((await w.call('router.sessions.get', {key: 'tg:5'})).lost, true);
});
