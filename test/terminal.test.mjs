import assert from 'node:assert/strict';
import test from 'node:test';
import { testScreen } from '@flinbein/pappai-tui/testing';
import { openTerminal } from '../src/terminal/app.mjs';
import { error, flush } from './fake-agent.mjs';
import { CONFIG, rule, setup } from './world.mjs';

const ctrl = {ctrl: true}, sleep = ms => new Promise(r => setTimeout(r, ms));
const NODES = [{id: 'T', parentId: null, type: 'team', name: 'Team'}, ...[['PROFILE', 'Codex'], ['OTHER', 'Claude'], ['BOT', 'Telegram'], ['CRON', 'Clock'], ['ROUTER', 'Router']].map(([id, name]) => ({id, parentId: 'T', type: 'app', name}))];
const data = {type: 'object', properties: {chat: {type: 'integer'}, message: {type: 'object', properties: {kind: {enum: ['text', 'media']}, outgoing: {type: 'boolean'}}}}};
const FEATURES = {BOT: {'$.node.get': {type: 'method'}, 'msg.new': {type: 'event', description: 'A new message.', schema: {data}}, 'msg.edited': {type: 'event', schema: {data}}, 'msg.send': {type: 'method', description: 'Send a message.', schema: {input: {type: 'object', properties: {chat: {type: 'integer'}, text: {type: 'string'}}}}}}};
const KEYS = {own: [{name: 'project', root: '/workspace/project', mode: 'RW'}, {name: 'code', root: '/workspace/code', mode: 'R'}], received: [{origin: '~', key: 'workspace', root: '/workspace', mode: 'RW', opened: null}]};

async function world(t, {models = null, config = CONFIG, size, before = () => {}, keys = KEYS, help = async node => FEATURES[node] ?? {}, nodes = () => NODES} = {}) {
  const r = await setup(t, config), log = [];
  await before(r);
  const api = {
    self: 'ROUTER',
    // As over the wire: what the form holds is not what the router holds.
    own: async (method, input = {}) => { log.push([method, input]); return structuredClone(await r.call(method, structuredClone(input))); },
    call: async (node, method) => {
      if (method === '$.files.state') { if (!keys) throw error('pappai.permission_denied'); return keys; }
      if (method === 'agent.models') { await models; return {models: [{id: 'big', name: 'Big', isDefault: true, efforts: ['low', 'high']}, {id: 'small', name: 'Small', efforts: ['low']}]}; }
      throw error('pappai.permission_denied');
    },
    nodes: async () => nodes(), help, folders: async path => ({'/': ['workspace'], '/workspace': ['code', 'project']})[path] ?? [],
  };
  const s = await testScreen(size), w = {...s, r, log, exits: 0};
  t.after(() => s.close());
  w.shell = openTerminal(s.renderer, {api, stored: await api.own('router.config.get'), pollMs: 20, onExit: () => { w.exits++; }});
  w.until = async (pattern, no = false) => { let f; for (let i = 0; i < 150; i++) { f = await s.frame(); if (pattern.test(f) !== no) return f; await sleep(15); } assert.fail(`${pattern} ${no ? 'stayed' : 'did not appear'}:\n${f}`); };
  w.focus = key => { assert.ok(w.shell.ui.focusKey(key), `no ${key} in ${w.shell.ui.ring.map(e => e.key).join(' ')}`); return s.frame(); };
  w.press = async key => { await w.focus(key); return s.key('enter'); };
  w.ready = async key => { for (let i = 0; i < 150; i++) { await s.frame(); if (w.shell.ui.ring.some(e => e.key === key)) return; await sleep(15); } assert.fail(`no ${key}`); };
  w.fill = async (key, text) => { await w.focus(key); await s.key('u', ctrl); await s.key('k', ctrl); return s.type(text); };
  w.go = async page => { w.shell.go(page); return s.frame(); };
  w.config = () => r.configs.get().config;
  w.save = async (pattern = /Saved\./) => { await s.key('s', ctrl); return w.until(pattern); };
  await s.frame();
  return w;
}
const say = (id, text, more = {}) => ({id, turn: 'T2', kind: 'message', role: 'assistant', status: 'completed', text, final: true, ...more});

test('the keys show what their sessions do and how full they are', async t => {
  const w = await world(t, {before: async r => { await r.message(5); await r.message(6); r.agent.end('S1'); await flush(); }});
  let f = await w.until(/tg:5/);
  assert.match(f, /tg:6 +working/);
  assert.match(f, /tg:5 +idle/);
  assert.match(f, /codex/);
  assert.match(f, /context 10 of 800 · size 0MB of 50MB · age 0m of 7d/);
  await w.r.message(7);
  f = await w.until(/tg:7/);
});

test('the chat of a key goes on by itself, and a message is written to it', async t => {
  const w = await world(t, {before: async r => {
    await r.message(5);
    r.agent.sessions.get('S1').items = [
      {id: '1', turn: 'T2', kind: 'message', role: 'user', text: JSON.stringify({events: [{from: 'BOT', event: 'msg.new', data: {chat: 5, text: 'hey\u202e there\x1b[2J'}}]})},
      {id: '2', turn: 'T2', kind: 'tool', name: 'exec_command', status: 'completed'}, say('3', 'The first answer')];
  }});
  await w.until(/tg:5/);
  await w.click('tg:5');
  let f = await w.until(/The first answer/);
  assert.match(f, /◇ msg\.new from Telegram/);
  assert.match(f, /hey  there/);
  assert.doesNotMatch(f, /\x1b|\u202e/);
  assert.match(f, /› exec_command/);
  assert.match(f, /codex · working/);
  w.r.agent.sessions.get('S1').items.push(say('4', 'The second answer'));
  await w.until(/The second answer/);
  await w.type('do it');
  await w.press('chat:send');
  await w.until(/do it/, true);
  for (let i = 0; i < 50 && w.r.agent.inputs().length < 2; i++) await sleep(20);
  assert.equal(w.r.agent.inputs().at(-1), 'do it');
  await w.press('chat:interrupt');
  await w.until(/codex · idle/);
  assert.equal(w.r.agent.named('interrupt').length, 1);
  await w.press('chat:back');
  assert.match(await w.until(/New chat/), /tg:5/);
});

test('what the router adds to a message is shown as text', async t => {
  const w = await world(t, {before: async r => {
    await r.message(5);
    const from = (id, message) => say(id, JSON.stringify(message), {role: 'user'});
    r.agent.sessions.get('S1').items = [from('1', {handoff: 'Goal: tea\nLeft: milk'}), from('2', {handoff: null, notice: {size: '52MB', limit: '100MB'}, events: [{from: 'BOT', event: 'msg.new', data: {}}]}), from('3', {events: [null]}), from('4', {moved: 'full'}), from('5', {moved: 'history'})];
  }});
  await w.until(/tg:5/);
  await w.click('tg:5');
  const f = await w.until(/Goal: tea/);
  assert.match(f, /The summary of the earlier session[^]*Goal: tea *\n[^]*Left: milk/);
  assert.match(f, /The earlier history is lost[^]*Notice: size 52MB, limit 100MB[^]*msg\.new from Telegram/);
  assert.match(f, /▸ \{"events":\[null\]\}/);
  assert.match(f, /The session moved here whole[^]*The session moved here with its history/);
});

test('a long history opens at its end and is read on in pages', async t => {
  const w = await world(t, {size: {width: 80, height: 24}, before: async r => { await r.message(5); r.agent.sessions.get('S1').items = Array.from({length: 45}, (_, i) => say(`i${i}`, `answer ${i}.`)); }});
  await w.until(/tg:5/);
  await w.click('tg:5');
  let f = await w.until(/answer 44\./);
  assert.match(f, /Write to the agent[^]*Send[^]*Delete/);
  await w.press('chat:earlier');
  await w.until(/answer 0\./);
  assert.match(await w.frame(), /This is the beginning/);
  await w.focus('chat:text');
  assert.match(await w.frame(), /answer 44\./);
});

test('clear and delete ask first, and a key without a session moves', async t => {
  const w = await world(t, {before: r => r.message(5)});
  await w.until(/tg:5/);
  await w.click('tg:5');
  await w.until(/working/);
  await w.press('chat:clear');
  assert.match(await w.frame(), /Start anew\?.*\n?.*/);
  await w.key('escape');
  assert.equal(w.r.store.key('tg:5').session, 'S1');
  await w.press('chat:clear'); await w.key('right'); await w.key('enter');
  await w.until(/no session/);
  assert.equal(w.r.store.key('tg:5').session, null);
  await w.press('chat:move');
  await w.press('move:go');
  await w.until(/claude · no session/);
  await w.press('chat:delete'); await w.key('right'); await w.key('enter');
  await w.until(/No sessions yet/);
  assert.equal(w.r.store.key('tg:5'), null);
});

test('a session moves to another agent and model, and the form tells how', async t => {
  const w = await world(t, {before: async r => { await r.message(5); r.agent.end('S1'); await flush(); r.transfer.status.OTHER = {gives: [], takes: ['history']}; r.transfer.offer = {tokens: 10, formats: [{format: 'history', bytes: 4}]}; }});
  await w.until(/tg:5/);
  await w.click('tg:5');
  await w.until(/codex · idle/);
  await w.press('chat:move');
  await w.until(/The usual one/);
  assert.match(await w.frame(), /claude/);
  assert.match(await w.frame(), /The new agent and its\s+provider get/);
  // The first is the usual one.
  await w.press('move:model'); await w.key('down'); await w.key('down'); await w.key('enter');
  await w.until(/Small/);
  await w.press('move:go');
  await w.until(/renewing/);
  w.r.agent.end(w.r.store.key('tg:5').next);
  await w.until(/Moved to claude with its history/);
  assert.deepEqual(w.log.find(([m]) => m === 'router.sessions.switch')[1], {key: 'tg:5', app: 'claude', model: 'small'});
});

test('a model that was typed before the list came stays in sight', async t => {
  const list = Promise.withResolvers(), w = await world(t, {models: list.promise, before: async r => { await r.message(5); r.agent.end('S1'); await flush(); }});
  await w.until(/tg:5/);
  await w.click('tg:5');
  await w.until(/codex · idle/);
  await w.press('chat:move');
  await w.fill('move:model', 'op');
  list.resolve();
  await w.until(/│ op /);
  await sleep(60);
  assert.match(await w.frame(), /│ op .*▾/);
});

test('the same agent goes on with another model', async t => {
  const w = await world(t, {before: async r => { await r.message(5); r.agent.end('S1'); await flush(); }});
  await w.until(/tg:5/);
  await w.click('tg:5');
  await w.until(/codex · idle/);
  await w.press('chat:move');
  await w.press('move:app'); await w.key('up'); await w.key('enter');
  await w.until(/Only the model changes/);
  await w.press('move:go');
  assert.match(await w.until(/Choose/), /Choose another model or another agent/);
  await w.press('move:model'); await w.key('down'); await w.key('down'); await w.key('enter');
  await w.press('move:go');
  await w.until(/The model is changed/);
  assert.deepEqual([w.r.store.key('tg:5').session, w.r.agent.sessions.get('S1').settings.model], ['S1', 'small']);
  await w.press('chat:move'); await w.press('move:back');
  await w.until(/codex · idle/);
});

test('an agent says how much of a session may come to it', async t => {
  const w = await world(t);
  await w.go('agents');
  await w.press('app:claude');
  await w.focus('app:claude:transfer');
  await w.until(/Everything that is possible/);
  await w.press('app:claude:transfer'); await w.key('down'); await w.key('enter');
  await w.save();
  assert.equal(w.config().apps.claude.transfer, 'history');
});

test('a new chat starts with a key, an agent and a message', async t => {
  const w = await world(t);
  await w.until(/No sessions yet/);
  await w.press('chat:new');
  await w.press('new:send');
  assert.match(await w.frame(), /Name the chat/);
  await w.fill('new:key', 'mine');
  await w.focus('new:text'); await w.type('hello');
  await w.press('new:send');
  await w.until(/codex · working/);
  assert.deepEqual(w.r.agent.inputs(), ['hello']);
});

test('hundreds of keys come in pages, and one is opened by its name', async t => {
  const w = await world(t, {before: r => { for (let i = 0; i < 45; i++) r.store.bind(`k${i}.`, {app: 'codex', chat: {}, usedAt: 1000 + i}); }});
  await w.until(/k44\./);
  assert.ok(w.log.filter(([m]) => m === 'router.sessions.list').every(([, i]) => i.limit === 20));
  await w.press('list:next');
  await w.until(/k24\./);
  await w.press('list:next');
  await w.until(/k4\./);
  await w.press('list:back');
  await w.until(/k24\./);
  await w.fill('find', 'nothing'); await w.press('find:open');
  await w.until(/No such key/);
  await w.fill('find', 'k7.'); await w.press('find:open');
  await w.until(/codex · no session/);
});

test('an agent APP that does not answer leaves its keys in the list', async t => {
  const w = await world(t, {before: async r => { await r.message(5); const e = error('pappai.app_stopped'); r.agent.fail('get', e, 1000); r.agent.fail('history', e, 1000); }});
  assert.match(await w.until(/tg:5/), /the agent APP does not say more/);
  await w.click('tg:5');
  await w.until(/The history cannot be read: pappai\.app_stopped/);
});

test('the subscriptions of agents are listed and deleted', async t => {
  const w = await world(t, {before: async r => { await r.message(5); await r.call('router.agent.subscriptions.add', {node: 'CRON', events: {daily: {properties: {id: {const: 7}}}}, reason: 'the digest'}, r.as('S1')); }});
  await w.go('subscriptions');
  const f = await w.until(/the digest/);
  assert.match(f, /daily \{"properties":\{"id":\{"const":7\}\}\} from Clock/);
  assert.match(f, /tg:5 · codex/);
  await w.click('Delete'); await w.key('right'); await w.key('enter');
  await w.until(/No agent has subscribed/);
  assert.equal(w.r.store.subscriptions('tg:5').length, 0);
});

test('a router without agents gets its first one', async t => {
  const w = await world(t, {config: null, size: {width: 90, height: 40}});
  await w.until(/Add an agent/);
  await w.press('app:add');
  const id = w.shell.ui.ring.find(e => e.key.endsWith(':name')).key.slice(0, -5);
  await w.press(`${id}:node:browse`);
  await w.type('Codex'); await w.key('enter');
  await w.press(`${id}:rpc:add`);
  await w.fill(`${id}:rpc:0:node`, 'BOT');
  await w.until(/APP that the agent|Telegram/);
  await w.press(`${id}:rpc:0:methods:add`);
  await sleep(50); await w.frame();
  await w.press(`${id}:rpc:0:methods:0:name:browse`);
  assert.match(await w.frame(), /msg\.\*/);
  assert.doesNotMatch(await w.frame(), /\$\.node/);
  await w.type('send'); await w.key('enter');
  await w.press(`${id}:rpc:0:methods:0:condition`);
  await w.press(`${id}:rpc:0:methods:0:0:path:browse`);
  await w.type('chat'); await w.key('enter');
  await w.fill(`${id}:rpc:0:methods:0:0:values`, '5');
  await w.ready(`${id}:files:["..","project"]`);
  await w.press(`${id}:files:["..","project"]`); await w.key('down'); await w.key('enter');
  await w.press(`${id}:exec`); await w.key('down'); await w.key('enter');
  await w.save();
  assert.deepEqual(w.config().apps, {codex: {node: 'PROFILE', lease: {rpc: [{node: 'BOT', methods: {'msg.send': {properties: {chat: {enum: ['5', 5]}}, required: ['chat']}}}], files: {open: [{origin: '..', key: 'project', action: 'open'}]}, exec: true}}});
  assert.match(await w.frame(), /✓ saved/);
  assert.match(await w.until(/signed in/), /Account: signed in/);
});

test('file keys are written by hand when the router may not read them', async t => {
  const w = await world(t, {keys: null});
  await w.go('agents');
  await w.press('app:codex');
  await w.ready('app:codex:files:key');
  await w.fill('app:codex:files:key', 'project');
  await w.press('app:codex:files:add');
  await w.save();
  assert.deepEqual(w.config().apps.codex.lease, {rpc: [{node: 'BOT', methods: 'msg.send'}], files: {open: [{origin: '..', key: 'project', action: 'open'}]}});
});

test('a rule is made with its event and conditions', async t => {
  const w = await world(t, {size: {width: 110, height: 40}});
  await w.go('rules');
  await w.press('rule:add');
  const id = w.shell.ui.ring.find(e => e.key.endsWith(':id')).key.slice(0, -3);
  await w.type('edit');
  await w.save(/Choose where the events come from/);
  await w.fill(`${id}:node`, 'BOT');
  await w.fill(`${id}:events:0:name`, 'msg.edited');
  await w.fill(`${id}:key`, 'tg:{{data.chat}}');
  await w.press(`${id}:events:0:condition`);
  await w.fill(`${id}:events:0:0:path`, 'message.outgoing');
  await w.fill(`${id}:events:0:0:values`, 'false');
  await w.press(`${id}:track:pending`); await w.key('down'); await w.key('enter');
  await w.save();
  const saved = w.config().rules[1];
  assert.deepEqual([saved.id, saved.node, saved.key, saved.track.pending], ['edit', 'BOT', 'tg:{{data.chat}}', 'replace']);
  assert.deepEqual(saved.events, {'msg.edited': {properties: {message: {properties: {outgoing: {enum: ['false', false]}}, required: ['outgoing']}}, required: ['message']}});
  assert.deepEqual(w.config().rules[0].events, rule.events);
});

test('an error of the router leads to its field', async t => {
  const w = await world(t);
  await w.go('rules');
  await w.press('rule:new');
  await w.fill('rule:new:key', '{{nothing');
  await w.go('settings');
  await w.save(/expected a template/);
  assert.deepEqual([w.shell.page, w.shell.ui.focused().key], ['rules', 'rule:new:key']);
  assert.equal(w.config().rules[0].key, rule.key);
  await w.click('Discard');
  assert.match(await w.frame(), /✓ saved/);
});

test('a schema that is no list of conditions is edited as JSON', async t => {
  const w = await world(t, {size: {width: 100, height: 50}, config: {...CONFIG, rules: [{...rule, events: {'msg.new': {properties: {chat: {minimum: 5}}}, 'msg.edited': {properties: {chat: {const: 5}}, required: ['chat']}}}]}});
  await w.go('rules');
  await w.press('rule:new');
  assert.match(await w.frame(), /"minimum": 5/);
  await w.press('rule:new:events:0:form');
  assert.match(await w.frame(), /says more than which values/);
  await w.press('rule:new:events:1:form');
  assert.match(await w.frame(), /"const": 5/);
  assert.match(await w.frame(), /✓ saved|● unsaved/);
  await w.press('rule:new:events:1:form');
  await w.fill('rule:new:reason', 'x');
  await w.save();
  assert.deepEqual(w.config().rules[0].events, {'msg.new': {properties: {chat: {minimum: 5}}}, 'msg.edited': {properties: {chat: {const: 5}}, required: ['chat']}});
});

test('a change made elsewhere is taken in, and one of the same field is told', async t => {
  const w = await world(t), change = f => { const c = structuredClone(w.config()); f(c); return w.r.call('router.config.set', {config: c}); };
  await w.go('settings');
  await w.until(/Folder/);
  await w.fill('defaults:cwd', '/mine');
  await change(c => { c.rules[0].reason = 'theirs'; });
  await w.save();
  assert.deepEqual([w.config().rules[0].reason, w.config().defaults.cwd], ['theirs', '/mine']);
  await w.fill('defaults:cwd', '/again');
  await change(c => { c.defaults.cwd = '/theirs'; });
  await w.until(/Somebody else has changed the same settings/);
  assert.equal(w.config().defaults.cwd, '/theirs');
  await w.save();
  assert.equal(w.config().defaults.cwd, '/again');
});

test('what the router lacks stands at its place', async t => {
  const w = await world(t, {before: r => { r.denied.add('ROUTER event BOT msg.new'); r.denied.add('ROUTER call BOT msg.send'); }});
  await w.go('rules');
  await w.until(/needs attention/);
  await w.press('rule:new');
  assert.match(await w.frame(), /"events":"msg\.new"/);
  await w.go('agents');
  await w.press('app:codex');
  assert.match(await w.frame(), /"methods":"msg\.send"/);
});

test('nodes that the router may not see are told with the rule for it', async t => {
  let seen = NODES.filter(n => ['T', 'ROUTER'].includes(n.id));
  const w = await world(t, {nodes: () => seen});
  await w.go('agents');
  await w.press('app:codex');
  await w.until(/For its name the router needs \{"node": true, "discover": true\}/);
  await w.press('app:codex:node:browse');
  assert.match(await w.until(/sees no other APPs/), /"discover": true/);
  assert.equal(w.shell.ui.overlay, null);
  seen = NODES;
  await w.go('rules');
  await w.until(/from Telegram/);
});

test('a description that could not be read is asked for again', async t => {
  let closed = true;
  const w = await world(t, {help: async node => closed ? {} : FEATURES[node] ?? {}});
  await w.go('rules'); await w.press('rule:new');
  await w.until(/Key of the session/);
  assert.equal(w.shell.ui.ring.some(e => e.key === 'rule:new:events:0:name:browse'), false);
  closed = false;
  await w.go('settings'); await w.until(/New sessions/); await sleep(60);
  await w.go('rules');
  await w.ready('rule:new:events:0:name:browse');
});

test('the settings offer the models of the agent', async t => {
  const w = await world(t);
  await w.go('settings');
  await w.until(/Model +/);
  await sleep(60); await w.frame();
  await w.press('defaults:model'); await w.key('down'); await w.key('down'); await w.key('enter');
  await w.fill('defaults:rotate:renewFrom', '50');
  await w.save();
  assert.deepEqual([w.config().defaults.model, w.config().defaults.rotate.renewFrom, w.config().defaults.app], ['small', 0.5, 'codex']);
});

test('every page fits into a narrow window', async t => {
  const w = await world(t, {size: {width: 60, height: 20}, before: r => r.message(5)});
  await w.until(/tg:5/);
  for (const page of ['sessions', 'subscriptions', 'agents', 'rules', 'settings']) { await w.go(page); assert.ok(w.shell.ui.ring.length >= 5, page); }
  assert.match(await w.go('settings'), /Sessions .*Settings/);
  await w.go('rules'); await w.press('rule:new');
  assert.match(await w.go('rules'), /Rules/);
});

test('unsaved changes hold the window once', async t => {
  const w = await world(t);
  await w.go('settings');
  await w.fill('defaults:cwd', '/x');
  await w.key('c', ctrl);
  assert.equal(w.exits, 0);
  await w.key('c', ctrl);
  assert.equal(w.exits, 1);
});
