import assert from 'node:assert/strict';
import test from 'node:test';
import { fromDraft, newAccess, parseValues, placeOf, readConditions, rebase, toApp, toDraft, toRule, writeConditions } from '../src/terminal/model.mjs';

const CHAT = '-1005780712310';
const strict = {properties: {chatId: {enum: [CHAT]}, message: {properties: {outgoing: {const: false}}, required: ['outgoing']}}, required: ['chatId', 'message']};
const CONFIG = {
  apps: {
    codex: {node: 'PROFILE', lease: {rpc: [{node: 'BOT', methods: {'msg.send': {properties: {chatId: {enum: [CHAT]}}}}, events: {'msg.reaction': strict}}, {node: 'CRON', methods: ['add', 'list'], events: true}, {node: ['A', 'B'], methods: '**', deny: true}],
      files: {open: [{origin: '..', key: 'project', action: 'open'}, {origin: '~', key: 'workspace', action: 'open-r'}]}, exec: {network: false}}, rotate: {maxSize: '100MB', renewFrom: 0.335}},
    claude: {node: 'OTHER', transfer: 'history', lease: {files: true}}, bare: {node: 'BARE'}, empty: {node: 'E', lease: {}},
  },
  defaults: {app: 'codex', cwd: '/workspace', project: {skills: false}, skills: ['/s'], instructions: ' as it is\n', rotate: {maxTokens: 200000, maxSize: '50MB', maxAge: '7d'}},
  rules: [
    {id: 'one', node: 'BOT', events: {'msg.new': strict, 'msg.other': true, 'msg.odd': {properties: {n: {minimum: 5}}}}, key: 'tg:{{data.chatId}}', reason: 'r', track: {key: '{{data.id}}', absent: 'ignore', pending: 'replace', processing: 'steer'}, batch: {key: 'b'}, chat: {app: 'claude'}},
    {id: 'two', node: ['X', 'Y'], events: ['a', 'b.*'], key: 'k', track: {absent: 'enqueue', pending: 'enqueue', processing: 'steer'}},
    {id: 'three', node: 'Z', events: ['only'], key: 'k', chat: {}}, {id: 'four', node: 'Z', events: ['!x', true], key: 'k'}, {id: 'five', node: 'Z', events: true, key: 'k'},
  ],
};
const app = (d, name) => d.apps.find(a => a.name === name), rule = (d, id) => d.rules.find(r => r.id === id);

test('a configuration comes back as it was, also beside a change', () => {
  assert.deepEqual(fromDraft(toDraft(CONFIG)), {config: CONFIG, problems: []});
  assert.deepEqual(fromDraft(toDraft({})), {config: {apps: {}, defaults: {}, rules: []}, problems: []});
  const d = toDraft(CONFIG), expected = structuredClone(CONFIG);
  app(d, 'codex').node = 'NEW'; expected.apps.codex.node = 'NEW';
  rule(d, 'one').reason = 'R'; expected.rules[0].reason = 'R';
  rule(d, 'four').key = 'K'; expected.rules[3].key = 'K';
  rule(d, 'five').key = 'K'; expected.rules[4].key = 'K';
  d.chat.f.model = 'm'; expected.defaults.model = 'm';
  Object.assign(app(d, 'claude'), {exec: 'offline'}); expected.apps.claude.lease.exec = {network: false};
  assert.deepEqual(fromDraft(d), {config: expected, problems: []});
});

test('conditions stand for a schema that wants its fields', () => {
  assert.deepEqual(readConditions(strict), {conditions: [{path: 'chatId', values: CHAT, was: [CHAT]}, {path: 'message.outgoing', values: 'false', was: [false]}], loose: false});
  // What is a text in one APP is a number in another.
  assert.deepEqual(writeConditions([{path: 'chatId', values: '5, abc'}, {path: 'message.outgoing', values: 'false'}, {path: 'message.sender.id', values: '"7"'}]), {
    properties: {chatId: {enum: ['5', 5, 'abc']}, message: {properties: {outgoing: {enum: ['false', false]}, sender: {properties: {id: {const: '7'}}, required: ['id']}}, required: ['outgoing', 'sender']}}, required: ['chatId', 'message']});
  // What the schema had keeps its type, and what is added takes it.
  const [number] = readConditions({properties: {n: {const: 5}}, required: ['n']}).conditions;
  assert.deepEqual([number.values, '5, 6', 'x'].map(values => writeConditions([{...number, values}]).properties.n), [{const: 5}, {enum: [5, 6]}, {const: 'x'}]);
  const back = readConditions(writeConditions([{path: 'a.b', values: '5, x, "a, b"'}]));
  assert.deepEqual(back.conditions, [{path: 'a.b', values: '5, x, "a, b"', was: ['5', 5, 'x', 'a, b']}]);
  assert.equal(readConditions({properties: {chatId: {const: 1}}}).loose, true);
  for (const odd of [{properties: {a: {minimum: 1}}}, {properties: {a: {const: {}}}}, {required: ['a']}, {additionalProperties: false}, {properties: {a: {enum: []}}}, {const: 1}, true, null, {properties: {'a.b': {const: 1}}, required: ['a.b']}, {properties: {a: {properties: {}}}, required: ['a']}])
    assert.equal(readConditions(odd), null, JSON.stringify(odd));
});

test('values are told apart', () => {
  assert.deepEqual(parseValues('123, abc ,true, 1e3, 007, 12345678901234567890'), ['123', 123, 'abc', 'true', true, '1e3', '007', '12345678901234567890']);
  assert.deepEqual([parseValues(''), parseValues('""'), parseValues('"a" b'), parseValues('"a'), parseValues(',,x')], [[], [''], null, ['"a'], ['x']]);
});

test('a schema that lets missing fields through stays JSON', () => {
  const loose = {'msg.new': {properties: {chatId: {const: CHAT}}}}, [{events}] = toDraft({rules: [{id: 'a', node: 'B', events: loose, key: 'k'}]}).rules;
  assert.deepEqual([JSON.parse(events.f.list[0].json), events.f.list[0].conditions], [loose['msg.new'], []]);
});

test('new entries make a configuration', () => {
  const d = toDraft({});
  const a = {...toApp(null, {}, 'new1'), name: 'codex', node: 'PROFILE', exec: 'network'}, access = newAccess();
  Object.assign(access.f, {node: 'BOT'});
  access.f.methods.list.push({name: 'msg.send', json: null, conditions: []}, {name: 'msg.edit', json: null, conditions: []});
  a.rpc.push(access);
  a.files.f.open[JSON.stringify(['..', 'project'])] = 'open';
  a.rotate.f.renewFrom = '50%';
  d.apps.push(a);
  const r = {...toRule({}, 'new2'), id: 'tg', key: 'k'};
  r.node.f = 'BOT';
  r.events.f.list.push({name: 'msg.new', json: null, conditions: [{path: 'chatId', values: 'x'}]});
  d.rules.push(r);
  d.chat.f.app = 'codex';
  assert.deepEqual(fromDraft(d), {problems: [], config: {defaults: {app: 'codex'},
    apps: {codex: {node: 'PROFILE', lease: {rpc: [{node: 'BOT', methods: ['msg.send', 'msg.edit']}], files: {open: [{origin: '..', key: 'project', action: 'open'}]}, exec: true}, rotate: {renewFrom: 0.5}}},
    rules: [{id: 'tg', node: 'BOT', events: {'msg.new': {properties: {chatId: {const: 'x'}}, required: ['chatId']}}, key: 'k'}]}});
});

test('what no configuration can say is a problem of its field', () => {
  const keys = change => { const d = toDraft(CONFIG); change(d); return fromDraft(d).problems.map(p => [p.page, p.key]); };
  const one = 'rule:one', codex = 'app:codex';
  assert.deepEqual(keys(d => { d.apps.push(toApp(null, {}, 'n')); }), [['agents', 'n:name'], ['agents', 'n:node']]);
  assert.deepEqual(keys(d => { d.apps.push({...toApp(null, {node: 'N'}, 'n'), name: 'codex', exec: 'network'}); }), [['agents', 'n:name'], ['agents', 'n:exec']]);
  assert.deepEqual(keys(d => { app(d, 'codex').rpc[2].f.json = '{'; app(d, 'codex').rpc.push(newAccess()); app(d, 'codex').rotate.f.renewFrom = '100'; }), [['agents', `${codex}:rpc:2:json`], ['agents', `${codex}:rpc:3:node`], ['agents', `${codex}:rotate:renewFrom`]]);
  assert.deepEqual(keys(d => { d.rules.push(toRule({}, 'n')); }), ['id', 'node', 'events:add', 'key'].map(k => ['rules', `n:${k}`]));
  assert.deepEqual(keys(d => { rule(d, 'two').id = 'one'; }), [['rules', 'rule:two:id']]);
  assert.deepEqual(keys(d => { const {list} = rule(d, 'one').events.f; list[0].conditions[1].values = ''; list[1].name = 'msg.new'; list[2].json = 'x'; }), [['rules', `${one}:events:0:1:values`], ['rules', `${one}:events:1:name`], ['rules', `${one}:events:2:json`]]);
  assert.deepEqual(keys(d => { rule(d, 'one').events.f.list[0].conditions.push({path: 'chatId', values: '1'}, {path: 'chatId.x', values: '1'}, {path: '', values: '1'}); }), [2, 3, 4].map(i => ['rules', `${one}:events:0:${i}:path`]));
  assert.deepEqual(keys(d => { Object.assign(d.rotate.f, {maxTokens: 'x', maxSize: '5', maxAge: 'week'}); }), [['settings', 'defaults:rotate:maxTokens'], ['settings', 'defaults:rotate:maxAge']]);
});

test('a change of somebody else is taken in, and that of the user stays', () => {
  const theirs = structuredClone(CONFIG), mine = toDraft(CONFIG);
  theirs.apps.claude.node = 'THEIRS'; theirs.apps.added = {node: 'ADDED'}; delete theirs.apps.bare; theirs.defaults.effort = 'high'; theirs.rules.reverse();
  app(mine, 'codex').node = 'MINE'; rule(mine, 'two').key = 'MINE'; mine.rules = mine.rules.filter(r => r.id !== 'three'); mine.chat.f.model = 'mine'; mine.rules.push({...toRule({node: 'N', events: 'e'}, 'new'), id: 'new', key: 'k'});
  const {draft, clash} = rebase(mine, CONFIG, theirs), {config, problems} = fromDraft(draft);
  assert.deepEqual([clash, problems], [false, []]);
  assert.deepEqual(Object.fromEntries(Object.entries(config.apps).map(([n, a]) => [n, a.node])), {codex: 'MINE', claude: 'THEIRS', empty: 'E', added: 'ADDED'});
  assert.deepEqual([config.defaults.model, config.defaults.effort], ['mine', 'high']);
  assert.deepEqual(config.rules.map(r => [r.id, r.key]), [['five', 'k'], ['four', 'k'], ['two', 'MINE'], ['one', 'tg:{{data.chatId}}'], ['new', 'k']]);
});

test('two changes of the same thing are told', () => {
  const clash = (theirs, mine) => { const c = structuredClone(CONFIG), d = toDraft(CONFIG); theirs(c); mine(d); return rebase(d, CONFIG, c).clash; };
  assert.equal(clash(c => { c.rules[0].key = 'a'; }, d => { rule(d, 'one').key = 'b'; }), true);
  assert.equal(clash(c => { c.rules[0].key = 'a'; }, d => { d.rules.shift(); }), true);
  assert.equal(clash(c => { c.rules.shift(); }, d => { rule(d, 'one').key = 'b'; }), true);
  assert.equal(clash(c => { c.defaults.rotate.maxAge = '1d'; }, d => { d.rotate.f.maxAge = '2d'; }), true);
  assert.equal(clash(c => { c.defaults.rotate.maxAge = '1d'; }, d => { d.rotate.f.maxAge = '1d'; }), false);
});

test('a path of an error leads to its field', () => {
  const d = toDraft(CONFIG), key = path => placeOf(path, d)?.key;
  assert.deepEqual(placeOf('/rules/1/events', d), {page: 'rules', item: 'rule:two', key: 'rule:two:events:add'});
  assert.deepEqual(['/apps/codex', '/apps/codex/lease/rpc/0', '/apps/codex/lease/rpc/2', '/apps/codex/rotate/maxAge', '/apps/no', '/rules', '/rules/0/chat/app', '/rules/0/track/key', '/defaults/rotate/renewFrom', '/defaults/cwd'].map(key),
    ['app:codex:node', 'app:codex:rpc:0:node', 'app:codex:rpc:2:json', 'app:codex:rotate:maxAge', 'app:add', 'rule:add', 'rule:one:chat:app', 'rule:one:track:key', 'defaults:rotate:renewFrom', 'defaults:cwd']);
  assert.equal(placeOf('', d), null);
});

test('how much of a session may come is written only when it was chosen', () => {
  const d = toDraft(CONFIG), expected = structuredClone(CONFIG);
  assert.deepEqual([app(d, 'claude').transfer, app(d, 'bare').transfer], ['history', 'full']);
  app(d, 'claude').transfer = 'handoff'; expected.apps.claude.transfer = 'handoff';
  app(d, 'bare').node = 'B'; expected.apps.bare.node = 'B';
  assert.deepEqual(fromDraft(d), {config: expected, problems: []});
  assert.equal(placeOf('/apps/claude/transfer', d).key, 'app:claude:transfer');
});
