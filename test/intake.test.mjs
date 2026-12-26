import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateRouterConfig } from '../src/config.mjs';
import { Intake, subscriptionList } from '../src/intake.mjs';
import { Store } from '../src/store.mjs';

const id = '{{data.message}}';
const rule = (name, extra = {}) => ({id: name, node: 'BOT', events: `msg.${name}`, key: 'tg:{{data.chat}}', reason: `About ${name}.`, ...extra});
const RULES = [
  rule('new', {track: {key: id, pending: 'ignore', processing: 'ignore'}, chat: {instructions: 'Be brief.'}}),
  rule('edit', {track: {key: id, absent: 'ignore', pending: 'replace', processing: 'steer'}}),
  rule('gone', {track: {key: id, absent: 'ignore', pending: 'remove', processing: 'steer'}}),
];
function setup(t, rules = RULES, {allowed = () => true} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'router-intake-')), store = new Store(join(dir, 'r.sqlite'));
  t.after(() => { store.close(); rmSync(dir, {recursive: true, force: true}); });
  const config = validateRouterConfig({apps: {codex: {node: 'PROFILE'}, claude: {node: 'OTHER'}}, defaults: {app: 'codex'}, rules});
  const woken = [], logs = [];
  const intake = new Intake({store, config: () => config, allowed, wake: key => woken.push(key), log: m => logs.push(m)});
  const send = (name, data, ids = [`rule:${name}`]) => intake.handle({name: `msg.${name}`, from: 'BOT', data, subscriptionIds: ids});
  const queue = (key = 'tg:1') => store.pending(key, 100).map(r => [r.body.event.name.slice(4), r.body.event.data.message, r.steer]);
  return {store, config, intake, send, queue, woken, logs};
}

test('the handler listens to the rules, the agents and their subscriptions', t => {
  const {store, config} = setup(t, [RULES[0]]);
  const sub = store.addSubscription('tg:1', {node: 'CRON', events: {daily: true}, reason: null, track: null});
  const agent = ['agent.session.turn', 'agent.sessions.changed', 'agent.status.changed'];
  assert.deepEqual(subscriptionList(config, store), [{id: 'rule:new', node: 'BOT', events: 'msg.new'}, {id: 'app:codex', node: 'PROFILE', events: agent}, {id: 'app:claude', node: 'OTHER', events: agent},
    {id: `sub:${sub.id}`, node: 'CRON', events: {daily: true}}]);
});

test('an event makes its key and waits in the queue', t => {
  const {store, send, woken} = setup(t);
  send('new', {chat: 1, message: 7});
  assert.deepEqual([store.key('tg:1').app, store.key('tg:1').chat], ['codex', {instructions: 'Be brief.'}]);
  const [r] = store.pending('tg:1', 10);
  assert.deepEqual(r.body, {event: {from: 'BOT', name: 'msg.new', data: {chat: 1, message: 7}}, rules: ['new'], reasons: {new: 'About new.'}});
  assert.deepEqual([r.source, r.track, woken], ['BOT', '7', ['tg:1']]);
});

test('an edit and a deletion find the message that still waits', t => {
  const {send, queue} = setup(t);
  for (const message of [7, 8, 9]) send('new', {chat: 1, message});
  send('new', {chat: 1, message: 7});
  send('edit', {chat: 1, message: 8});
  send('gone', {chat: 1, message: 9});
  assert.deepEqual(queue(), [['new', 7, false], ['edit', 8, false]]);
});

test('an edit of a message in the running turn joins it; one of an unknown message does nothing', t => {
  const {store, send, queue, woken} = setup(t);
  send('new', {chat: 1, message: 7});
  store.mark(store.pending('tg:1', 1).map(r => r.id), {state: 'sent', turn: 'T'});
  send('edit', {chat: 1, message: 7});
  send('edit', {chat: 1, message: 5});
  assert.deepEqual(queue(), [['edit', 7, true]]);
  woken.length = 0;
  send('edit', {chat: 2, message: 7});
  assert.deepEqual([store.key('tg:2'), woken], [null, []]);
});

test('without a track key the whole session counts', t => {
  const {store, send, queue} = setup(t, [rule('new')]);
  send('new', {chat: 1, message: 1});
  send('new', {chat: 1, message: 2});
  store.mark([store.pending('tg:1', 1)[0].id], {state: 'sending'});
  send('new', {chat: 1, message: 3});
  send('new', {chat: 1, message: 4});
  assert.deepEqual(queue(), [['new', 2, false], ['new', 3, true], ['new', 4, true]]);
  // A turn that the router did not start, from a chat by hand, counts too.
  store.bind('tg:2', {app: 'codex', session: 'S', turn: 'X'});
  send('new', {chat: 2, message: 5});
  assert.deepEqual(queue('tg:2'), [['new', 5, true]]);
});

test('several rules with one key give one record, different actions give none', t => {
  const {send, queue, store, logs} = setup(t, [rule('new'), rule('all', {events: 'msg.*'}), rule('odd', {track: {absent: 'ignore'}}), rule('far', {key: 'far', chat: {app: 'claude'}})]);
  send('new', {chat: 1, message: 1}, ['rule:new', 'rule:all', 'rule:far']);
  assert.deepEqual(store.pending('tg:1', 10).map(r => [r.body.rules, r.body.reasons]), [[['new', 'all'], {new: 'About new.', all: 'About all.'}]]);
  assert.deepEqual([queue('far').length, store.key('far').app], [1, 'claude']);
  send('new', {chat: 3, message: 1}, ['rule:new', 'rule:odd']);
  assert.equal(store.key('tg:3'), null);
  assert.match(logs[0], /track_conflict/);
});

test('an event without a key, an unknown rule and too much data change nothing', t => {
  const {send, store, logs} = setup(t);
  send('new', {message: 1});
  send('new', {chat: 1, message: null});
  send('new', {chat: 1, message: 1}, ['rule:removed']);
  assert.equal(store.key('tg:1'), null);
  send('new', {chat: 1, message: 1});
  send('new', {chat: 1, message: 2, text: 'secret'.repeat(50_000)});
  assert.deepEqual([store.count('tg:1'), store.key('tg:1').dropped], [1, 1]);
  assert.ok(!logs.join().includes('secret'));
});

test('a subscription of an agent brings only what its lease may see', async t => {
  const asked = [];
  const {store, intake, queue} = setup(t, RULES, {allowed: async (app, event) => { asked.push([app, event.data.message]); return event.data.message !== 2; }});
  store.bind('tg:1', {app: 'codex', session: 'S'});
  const {id: sub} = store.addSubscription('tg:1', {node: 'CRON', events: 'msg.new', reason: 'Every day.', track: null});
  const at = (message, ids) => intake.handle({name: 'msg.new', from: 'BOT', data: {chat: 1, message}, subscriptionIds: ids});
  await Promise.all([at(1, [`sub:${sub}`]), at(2, [`sub:${sub}`]), at(3, [`sub:${sub}`])]);
  assert.deepEqual(queue().map(([, m]) => m), [1, 3]);
  assert.deepEqual(store.pending('tg:1', 1)[0].body.reasons, {[sub]: 'Every day.'});
  asked.length = 0;
  await at(4, ['rule:new', `sub:${sub}`]);
  assert.deepEqual([queue().length, asked], [3, []], 'the rule goes first, and the owner needs no check');
  const late = at(5, [`sub:${sub}`]);
  store.deleteSubscription('tg:1', sub);
  await late;
  assert.equal(queue().length, 3);
});
