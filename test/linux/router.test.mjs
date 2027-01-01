// The router with real agent APPs in a real controller.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import nodeTest from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { appWorld, method } from './apps-helpers.ts';
// @ts-ignore: comes with the package
import { fakeProvider, providerConfig } from '/workspace/pkgs/tests/provider.mjs';

const [shard, shards] = (process.env.SHARD ?? '1/1').split('/').map(Number);
let count = 0;
const test = (name, run) => { if (count++ % shards === shard - 1) nodeTest(name, run); };
const PKGS = '/workspace/pkgs';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(what, fn, ms = 20_000) { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const v = await fn(); if (v) return v; } throw new Error(`timeout: ${what}`); }

async function world(t, {rotate} = {}) {
  const w = appWorld(), dir = mkdtempSync('/workspace/data/test-');
  chmodSync(dir, 0o755);
  const key = (path, access) => ({origin: '~', key: 'workspace', path, access});
  const inputs = [], gate = {hold: null};
  // The text of the last message says what the agent does: "run COMMAND", "hold" waits, anything else is answered.
  const provider = await fakeProvider(t, async (_, last) => {
    if (last.includes('_output')) return {text: 'done'};
    const text = JSON.parse(last).content?.at(-1).text ?? '';
    let m; try { m = JSON.parse(text); } catch { return {text: 'the summary'}; }
    inputs.push(m);
    if (m.moved && gate.moves) await (gate.hold ??= Promise.withResolvers()).promise;
    const say = m.events?.at(-1).data.message?.text ?? '';
    if (say === 'hold') await (gate.hold ??= Promise.withResolvers()).promise;
    return say.startsWith('run ') ? {call: {name: 'exec_command', args: {cmd: say.slice(4), yield_time_ms: 20_000}}} : {text: 'ok'};
  });
  mkdirSync('/run/pappai-admin', {recursive: true});
  const server = await listenAdminSocket('/run/pappai-admin/rpc.sock', w.ctx), apps = [];
  t.after(async () => { gate.hold?.resolve(); for (const id of apps) { try { w.ctx.apps.stop(id); } catch { /* stopped */ } } w.stopAll(); server.close(); await sleep(300); });
  const must = r => { assert.ok(r && !r.error, JSON.stringify(r?.error ?? 'no answer')); return r.result; };
  const own = async (node, name, input = {}) => must(await w.owner.call(node, name, input));

  const create = (name, permissions) => {
    mkdirSync(join(dir, name));
    const id = w.ctx.tree.create('~', 'app', {name, permissions, files: {open: [], keys: {code: key('/pkgs', 'R'), project: key(`/data/${basename(dir)}`, 'RW'), home: key(`/data/${basename(dir)}/${name}`, 'RW')}}, env: {vars: {HOME: [{$key: 'home'}]}}}).id;
    apps.push(id);
    return id;
  };
  const install = async (id, pkg) => {
    const setup = await new Promise(resolve => execFile('pappai', ['setup', id, '--', 'node', `${PKGS}/node_modules/@flinbein/${pkg}/bin/setup.mjs`], (e, _, err) => resolve({code: e ? e.code : 0, err})));
    assert.equal(setup.code, 0, setup.err);
    await own(id, '$.lifecycle.start');
  };
  const codex = async name => {
    const id = create(name, [{network: true}, {node: '.', events: ['agent.status.changed', 'account.**']}, {node: true, lease: true}]);
    const folder = join(dir, name, '.pappai-codex', id, 'codex');
    mkdirSync(folder, {recursive: true});
    writeFileSync(join(folder, 'config.toml'), providerConfig(provider));
    await install(id, 'pappai-app-codex');
    await own(id, 'agent.config.set', {config: {account: 'self'}});
    return id;
  };
  const bot = create('bot', null);
  const events = {type: 'event', description: 'x', schema: {data: {type: 'object'}}};
  await own(bot, '$.app.configure', {manifest: {handlers: {main: {run: {command: process.execPath, args: [`${PKGS}/tests/bot.mjs`]}, persistent: true, autorun: true}},
    features: {'telegram.message.send': method(), 'test.emit': method(), ...Object.fromEntries(['created', 'edited', 'deleted'].map(n => [`telegram.message.${n}`, events])), 'cron.daily': events, 'cron.secret': events}}});
  await own(bot, '$.lifecycle.start');
  const [first, second] = await Promise.all([codex('first'), codex('second')]);
  const router = create('router', [...[first, second].map(node => ({node, lease: true, methods: 'agent.**', events: 'agent.**'})), {node: bot, methods: 'telegram.**', events: true}, {node: '.', methods: true, events: true}]);
  await install(router, 'pappai-app-router');
  const lease = {rpc: [{node: bot, methods: 'telegram.message.send', events: 'cron.daily'}], files: {open: [{origin: '..', key: 'project', action: 'open'}]}, exec: true};
  const id = '{{data.message.messageId}}', chat = 'tg:{{data.chatId}}';
  const config = {apps: {first: {node: first, lease}, second: {node: second, lease}}, defaults: {app: 'first', cwd: dir, ...(rotate ? {rotate} : {})}, rules: [
    {id: 'new', node: bot, events: {'telegram.message.created': {properties: {message: {properties: {outgoing: {const: false}}}}}}, key: chat, reason: 'Reply.'},
    {id: 'edit', node: bot, events: 'telegram.message.edited', key: chat, reason: 'Edited.', track: {key: id, absent: 'ignore', pending: 'replace', processing: 'steer'}}]};
  const set = await own(router, 'router.config.set', {config});
  assert.deepEqual(set.warnings, []);
  must(await w.owner.req('subscriptions.add', {subscriptions: [{id: 'bot', node: bot}, {id: 'router', node: router}]}));
  let n = 0;
  const emit = (event, data) => own(bot, 'test.emit', {event, data});
  // Sessions belong to who gave their lease, so their owner here is the router.
  const agent = (node, name, input = {}) => new Promise((resolve, reject) => execFile('pappai', ['--as', router, 'call', node, `agent.session.${name}`, JSON.stringify(input)],
    (e, out, err) => e ? reject(new Error(err || out)) : resolve(JSON.parse(out))));
  return {...w, dir, own, must, agent, bot, router, first, second, config, provider, inputs, gate, emit,
    say: (chatId, text) => emit('telegram.message.created', {chatId, message: {messageId: ++n, outgoing: false, text}}),
    replies: () => w.owner.out.filter(m => m.params?.name === 'telegram.message.created' && m.params.data.message.outgoing).map(m => m.params.data),
    state: async chatId => (await own(router, 'router.sessions.list')).sessions.find(s => s.key === `tg:${chatId}`),
    idle: chatId => until(`tg:${chatId} is idle`, async () => { const s = (await own(router, 'router.sessions.list')).sessions.find(x => x.key === `tg:${chatId}`); return s?.session && !s.turn && !s.queued && s; }),
    seen: () => inputs.flatMap(m => m.events ?? []).map(e => e.data.message?.text)};
}

test('a message makes a session, and the agent answers with the rights of the router', async t => {
  const w = await world(t);
  await w.say('1', `run pappai call ${w.bot} telegram.message.send '{"chatId": "1", "text": "hello"}'`);
  await until('the answer', () => w.replies().length);
  assert.deepEqual(w.replies()[0].message.text, 'hello');
  const s = await w.idle('1');
  assert.deepEqual([s.app, w.inputs.length], ['first', 1], 'its own message does not come back');
  assert.deepEqual([w.inputs[0].reasons, w.inputs[0].events[0].from, w.inputs[0].events[0].rules], [{new: 'Reply.'}, w.bot, ['new']]);
  // Outside of the lease.
  await w.say('1', `run pappai call ${w.bot} test.emit '{"event": "cron.daily", "data": {}}' > ${w.dir}/no.txt 2>&1; pappai call ${w.router} router.config.get '{}' >> ${w.dir}/no.txt 2>&1; true`);
  await until('the second message', () => w.inputs.length === 2);
  await w.idle('1');
  const no = execFileSync('cat', [`${w.dir}/no.txt`]).toString();
  assert.equal(no.match(/permission_denied|not_found/g)?.length >= 2, true, no);
});

test('messages during a turn join it, other chats go on beside it', async t => {
  const w = await world(t);
  await w.say('1', 'hold');
  await until('the turn', () => w.gate.hold);
  await w.say('1', 'more');
  await w.say('2', 'other');
  await w.idle('2');
  await until('the message is in the turn', async () => (await w.state('1')).queued === 0);
  const {turn} = await w.state('1');
  assert.ok(turn);
  w.gate.hold.resolve();
  await w.idle('1');
  assert.deepEqual(w.seen().sort(), ['hold', 'more', 'other']);
});

test('an agent subscribes itself within its lease', async t => {
  const w = await world(t);
  const add = event => `pappai call ${w.router} router.agent.subscriptions.add '{"node": "${w.bot}", "events": "${event}", "reason": "Every day."}'`;
  await w.say('1', `run (pappai call ${w.router} router.agent.me '{}'; ${add('cron.daily')}; ${add('cron.secret')}) > ${w.dir}/out.txt 2>&1; true`);
  await until('the turn', () => w.inputs.length === 1);
  await w.idle('1');
  const out = execFileSync('cat', [`${w.dir}/out.txt`]).toString();
  assert.match(out, /"key":\s*"tg:1"[\s\S]*permission_denied/);
  await w.emit('cron.secret', {});
  await w.emit('cron.daily', {day: 1});
  await until('the event', () => w.inputs.length === 2);
  assert.deepEqual([w.inputs[1].events.map(e => [e.event, e.data]), Object.values(w.inputs[1].reasons)], [[['cron.daily', {day: 1}]], ['Every day.']]);
});

/** The controller knows the end of its own child once it has reaped it. Nobody reaps the others here: as zombies they are over. */
const running = pid => {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    return new RegExp(`^PPid:\\s+${process.pid}$`, 'm').test(status) || !/^State:\s+Z/m.test(status) || readdirSync(`/proc/${pid}/task`).length > 1;
  } catch { return false; }
};
test('a killed router loses no event that it has got', async t => {
  const w = await world(t);
  const pids = () => execFileSync('sh', ['-c', 'pgrep -f "[p]appai-app-router/src/main.mjs" || true']).toString().trim().split('\n').filter(Boolean);
  await until('the process', () => pids().length);
  const sent = [];
  for (let i = 0; i < 40; i++) {
    await w.say(`${i % 4}`, `m${i}`); sent.push(`m${i}`);
    await sleep(30);
    if (i === 12 || i === 26) {
      const old = pids();
      execFileSync('sh', ['-c', `kill -9 ${old.join(' ')}`]);
      // pappai delivers an event at most once: what it writes to a process that has just died is gone. Later ones wait for the next.
      // A process that waits for the disk may outlive its command line, and holds the channel until it is gone.
      await until('the end is noticed', () => !old.some(running));
      await sleep(50);
    }
  }
  await until('every message', () => { const seen = new Set(w.seen()); return sent.every(m => seen.has(m)); }, 40_000).catch(() => {});
  const seen = w.seen();
  assert.deepEqual(sent.filter(m => !seen.includes(m)), []);
  const repeated = new Set(w.inputs.filter(m => m.repeated).flatMap(m => m.events.map(e => e.data.message.text)));
  assert.deepEqual(seen.filter((m, i) => seen.indexOf(m) !== i && !repeated.has(m)), [], 'a second copy is marked');
});

test('a session is renewed and moved with its context', async t => {
  const w = await world(t, {rotate: {maxTokens: 10}});
  await w.say('1', 'one');
  const old = await until('the first session', async () => (await w.state('1'))?.session);
  await until('a new session', async () => { const s = await w.state('1'); return s.session !== old && !s.turn; });
  assert.equal(w.inputs.filter(m => m.handoff === 'the summary').length, 1);
  assert.equal((await w.agent(w.first, 'list')).sessions.length, 1, 'the old one is gone');
  await w.own(w.router, 'router.sessions.switch', {key: 'tg:1', app: 'second'});
  assert.equal((await w.idle('1')).app, 'second');
  assert.deepEqual([(await w.agent(w.first, 'list')).sessions.length, (await w.agent(w.second, 'list')).sessions.length], [0, 1]);
  await w.own(w.router, 'router.sessions.delete', {key: 'tg:1'});
  assert.equal((await w.agent(w.second, 'list')).sessions.length, 0);
});

test('a session moves whole, or with its history where no more is allowed', async t => {
  const w = await world(t), move = app => w.own(w.router, 'router.sessions.switch', {key: 'tg:1', app}), asked = () => JSON.stringify(w.provider.requests.at(-1));
  await w.say('1', 'run echo pel$((40 + 2))ican');
  const {session} = await w.idle('1');
  assert.deepEqual(await move('second'), {transfer: 'full'});
  assert.match(asked(), /pel42ican[^]*moved/, 'the model of the new agent sees what the earlier one has read');
  const moved = await w.idle('1');
  assert.deepEqual([moved.app, moved.session !== session], ['second', true]);
  assert.deepEqual([(await w.agent(w.first, 'list')).sessions.length, (await w.agent(w.second, 'list')).sessions.length], [0, 1]);
  // It works with the lease of its new entry, and the router knows it.
  await w.say('1', `run pappai call ${w.router} router.agent.me '{}' > ${w.dir}/me.txt 2>&1`);
  await until('the turn', () => w.seen().length === 2); await w.idle('1');
  const me = JSON.parse(readFileSync(`${w.dir}/me.txt`, 'utf8'));
  assert.deepEqual([me.key, me.app, me.session], ['tg:1', 'second', moved.session]);
  const {config} = await w.own(w.router, 'router.config.get');
  await w.own(w.router, 'router.config.set', {config: {...config, apps: {...config.apps, first: {...config.apps.first, transfer: 'history'}}}});
  assert.deepEqual(await move('first'), {transfer: 'history'});
  assert.match(asked(), /pel42ican[^]*moved/);
  assert.deepEqual(w.inputs.filter(m => m.moved).map(m => m.moved), ['full', 'history']);
  await w.say('1', 'after'); await until('the message', () => w.seen().includes('after')); await w.idle('1');
});

test('a move that does not come to its end leaves one session or none', async t => {
  const w = await world(t), count = async node => (await w.agent(node, 'list')).sessions.length, move = () => w.own(w.router, 'router.sessions.switch', {key: 'tg:1', app: 'second'});
  await w.say('1', 'one');
  const {session} = await w.idle('1');
  // The other agent is away.
  await w.own(w.second, '$.lifecycle.stop');
  await assert.rejects(move());
  assert.deepEqual([(await w.state('1')).app, (await w.state('1')).session], ['first', session]);
  await w.own(w.second, '$.lifecycle.start');
  // The router dies while the new session reads.
  w.gate.moves = true;
  const cut = move().catch(() => {});
  await until('the new session', () => w.inputs.some(m => m.moved));
  await w.own(w.router, '$.lifecycle.restart'); await cut;
  await until('the new one is gone', async () => await count(w.second) === 0);
  assert.equal((await w.state('1')).session, session);
  // The key is deleted while the new session reads.
  const seen = w.inputs.length, over = move().catch(() => {});
  await until('the new session', () => w.inputs.length > seen);
  await w.own(w.router, 'router.sessions.delete', {key: 'tg:1'}); await over;
  await until('both are gone', async () => await count(w.first) + await count(w.second) === 0);
  assert.equal(execFileSync('sh', ['-c', 'pgrep -f "[a]gent.session.(ex|im)port" || true']).toString(), '');
});

test('an agent hears of a limit, looks at its session and renews it', async t => {
  // Every answer of the model costs 15 tokens.
  const w = await world(t, {rotate: {maxTokens: 20, renewFrom: 0.5}});
  await w.say('1', 'one');
  const {session} = await w.idle('1');
  await w.say('1', `run (pappai call ${w.router} router.agent.me '{}'; pappai call ${w.router} router.agent.renew '{}') > ${w.dir}/out.txt 2>&1; true`);
  await until('a new session', async () => { const s = await w.state('1'); return s.session !== session && !s.turn; })
    .catch(async e => { console.log('#', JSON.stringify([await w.state('1'), w.inputs.map(m => m.notice ?? m.handoff ?? null)]), readFileSync(`${w.dir}/out.txt`, 'utf8')); throw e; });
  const out = readFileSync(`${w.dir}/out.txt`, 'utf8');
  assert.match(out, /"tokens":\s*15[\s\S]*"renew":\s*"available"[\s\S]*after this turn/, out);
  assert.deepEqual(w.inputs.map(m => m.notice ?? m.handoff ?? null), [null, {tokens: 15, limit: 20}, 'the summary']);
  await w.say('1', 'two'); await until('the message', () => w.seen().includes('two')); await w.idle('1');
  assert.deepEqual([w.seen().at(-1), (await w.agent(w.first, 'list')).sessions.length], ['two', 1]);
});

test('an agent has its context compacted after its turn', async t => {
  const w = await world(t);
  await w.say('1', `run (pappai call ${w.router} router.agent.compact '{}'; pappai call ${w.router} router.agent.renew '{}') > ${w.dir}/out.txt 2>&1; true`);
  await until('the turn', () => w.inputs.length === 1);
  const compacted = async () => { const {session} = await w.state('1'); return session && (await w.agent(w.first, 'history', {session})).items.filter(i => i.name === 'compact').length; };
  await until('the compaction', compacted);
  const {session} = await w.idle('1');
  assert.match(readFileSync(`${w.dir}/out.txt`, 'utf8'), /after this turn[\s\S]*renew_not_allowed/);
  await sleep(500);
  assert.deepEqual([await compacted(), w.inputs.length], [1, 1], 'nothing follows it');
  await w.say('1', 'two'); await until('the message', () => w.seen().includes('two'));
  assert.equal((await w.idle('1')).session, session);
});

test('a restart keeps the leases, and a lease that was deleted is made again', async t => {
  const w = await world(t);
  await w.say('1', 'one'); await w.idle('1');
  const before = (await w.own(w.router, 'router.status')).apps;
  await w.own(w.router, '$.lifecycle.restart');
  assert.deepEqual((await w.own(w.router, 'router.status')).apps, before);
  await w.say('1', 'two');
  await until('the message', () => w.seen().includes('two'));
  await w.idle('1');
  await w.own(before.first.lease, '$.node.delete');
  await w.say('1', 'three');
  await until('the message', () => w.seen().includes('three'));
  const after = (await w.own(w.router, 'router.status')).apps.first;
  assert.deepEqual([after.state, after.lease !== before.first.lease], ['ok', true]);
});

test('the router adds little to the way of a message', async t => {
  const w = await world(t);
  await w.say('1', 'warm'); await w.idle('1');
  const times = [];
  for (let i = 0; i < 10; i++) {
    const n = w.inputs.length, start = performance.now();
    await w.say('1', `t${i}`);
    while (w.inputs.length === n) await sleep(1);
    times.push(Math.round(performance.now() - start));
    await w.idle('1');
  }
  times.sort((a, b) => a - b);
  t.diagnostic(`event to the request of the model, ms: median ${times[5]}, worst ${times[9]}`);
  assert.ok(times[5] < 400, `${times}`);
});

test('a session that somebody deleted at its agent is replaced, and the next one knows it', async t => {
  const w = await world(t);
  await w.say('1', 'one');
  const {session} = await w.idle('1');
  await w.agent(w.first, 'delete', {session});
  await until('the key without a session', async () => !(await w.state('1')).session);
  await w.say('1', 'hold');
  await until('the next turn', () => w.seen().includes('hold'));
  await w.agent(w.first, 'delete', {session: (await w.state('1')).session});
  await until('the key without a session', async () => !(await w.state('1')).session);
  await w.say('1', 'two');
  await until('the message', () => w.seen().includes('two'));
  await w.idle('1');
  await w.say('1', 'three'); await until('the last message', () => w.seen().includes('three'));
  assert.deepEqual(w.inputs.map(m => [m.events[0].data.message.text, m.handoff]), [['one', undefined], ['hold', null], ['two', null], ['three', undefined]], 'the turn that was stopped does not run again');
  assert.equal((await w.agent(w.first, 'list')).sessions.length, 1);
});

test('router.terminal on a real terminal: read a session, write to it, change the settings and leave', async t => {
  const w = await world(t);
  await w.say('1', 'one'); await w.idle('1');
  // @ts-ignore: comes with the image
  const { default: xterm } = await import(`${PKGS}/node_modules/@xterm/headless/lib-headless/xterm-headless.js`);
  const term = new xterm.Terminal({rows: 44, cols: 120, allowProposedApi: true}), since = performance.now();
  const c = spawn('python3', [`${PKGS}/tests/terminal.py`, '44', '120', 'pappai', 'call', w.router, 'router.terminal', '--tty'], {stdio: ['pipe', 'pipe', 'inherit']});
  let code;
  c.stdout.on('data', d => term.write(d));
  c.on('close', x => { code = x; });
  term.onData(d => c.stdin.write(d));
  term.onBinary(d => c.stdin.write(Buffer.from(d, 'latin1')));
  t.after(() => c.kill());
  const lines = () => Array.from({length: term.rows}, (_, i) => term.buffer.active.getLine(term.buffer.active.viewportY + i)?.translateToString(true) ?? '');
  const shows = async (what, ms = 10_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (what.test(lines().join('\n'))) return; assert.fail(`${what} did not come:\n${lines().join('\n')}\n${code}`); };
  const click = async (text, dx = 1, dy = 0) => {
    await shows(new RegExp(text.replace(/[^\w ]/g, '\\$&')));
    const y = lines().findIndex(l => l.includes(text)), x = lines()[y].indexOf(text);
    for (const end of ['M', 'm']) c.stdin.write(`\x1b[<0;${x + dx + 1};${y + dy + 1}${end}`);
    await sleep(150);
  };
  const keys = async text => { c.stdin.write(text); await sleep(150); };

  await shows(/tg:1 +idle/);
  console.log(`# the terminal of the router shows its sessions after ${Math.round(performance.now() - since)} ms`);
  await shows(/context 15 of 200k/);
  await click('tg:1');
  await shows(new RegExp(`telegram\\.message\\.created from ${w.bot}[^]*"text":"one"[^]*ok`));
  await keys('from the owner'); await click('Send');
  await shows(/▸ from the owner[^]*the summary/);
  // The right to see the nodes brings their names, also while the terminal is open.
  await w.own(w.router, '$.permissions.set', {permissions: [...(await w.own(w.router, '$.permissions.get')).permissions, {node: true, discover: true}]});
  await click('Rules'); await shows(/telegram\.message\.created from bot/);
  await click('Agents'); await shows(/first +ready/);
  await click('first');
  await shows(/Account: signed in/);
  await shows(/telegram\.message\.send[^]*A test method\./);
  await click('Settings'); await shows(/Folder/);
  await keys('\x1b[6~');
  await click('Size of the session', 3, 2); await keys('\x15\x0b70MB'); await keys('\x13');
  await shows(/Saved\./);
  assert.equal((await w.own(w.router, 'router.config.get')).config.defaults.rotate.maxSize, '70MB');
  await keys('\x03');
  await until('the end', () => code !== undefined);
  assert.equal(code, 0, lines().join('\n'));
  assert.equal(term.buffer.active.type, 'normal');
});
