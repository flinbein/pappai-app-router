import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Store } from '../src/store.mjs';

const open = t => {
  const dir = mkdtempSync(join(tmpdir(), 'router-store-')), file = join(dir, 'state', 'router.sqlite');
  const stores = [];
  const make = () => { const s = new Store(file); stores.push(s); return s; };
  t.after(() => { for (const s of stores) s.close(); rmSync(dir, {recursive: true, force: true}); });
  return make;
};
const record = (n, extra = {}) => ({key: 'k', track: null, batch: null, source: 'BOT', absent: 'enqueue', body: {n}, ...extra});

test('keys, records, subscriptions and leases survive a restart', t => {
  const make = open(t), a = make();
  a.bind('k', {app: 'codex', chat: {instructions: 'x'}});
  a.bind('k', {session: 'S', createdAt: 5});
  a.enqueue(record(1));
  const {id} = a.addSubscription('k', {node: 'CRON', events: 'daily', reason: 'r', track: {absent: 'enqueue'}});
  a.setLease('codex', {node: 'PROFILE', lease: 'L', own: 'O'});
  a.close();
  const b = make();
  assert.deepEqual(b.key('k'), {key: 'k', app: 'codex', session: 'S', chat: {instructions: 'x'}, turn: null, createdAt: 5, next: null, nextApp: null, dropped: 0, lost: 0, want: null, notice: null, warned: 0});
  assert.deepEqual(b.pending('k', 10).map(r => r.body), [{n: 1}]);
  assert.deepEqual(b.subscriptions('k'), [{id, key: 'k', node: 'CRON', events: 'daily', reason: 'r', track: {absent: 'enqueue'}}]);
  assert.deepEqual(b.leases(), {codex: {node: 'PROFILE', lease: 'L', spec: {}, own: 'O', off: false}});
  assert.equal(b.keyOf('S').key, 'k');
  assert.equal(b.key('other'), null);
});

test('records keep the order in which they came, also when one is replaced', t => {
  const s = open(t)();
  const ids = [1, 2, 3].map(n => s.enqueue(record(n, {track: `m${n}`})));
  s.replace(ids[1], {n: 22});
  s.enqueue(record(4, {key: 'other'}));
  assert.deepEqual(s.pending('k', 10).map(r => r.body.n), [1, 22, 3]);
  s.remove(ids[0]);
  assert.deepEqual(s.pending('k', 1).map(r => r.body.n), [22]);
});

test('a record is absent, pending or processing', t => {
  const s = open(t)();
  const id = s.enqueue(record(1, {track: 'm1'}));
  assert.equal(s.find('k', 'm1', 'BOT').state, 'pending');
  assert.equal(s.find('k', 'm2', 'BOT'), null);
  assert.equal(s.find('k', null).id, id, 'without a track key any record of the session counts');
  s.mark([id], {state: 'sending'});
  s.mark([id], {state: 'sent', turn: 'T'});
  assert.deepEqual([s.find('k', 'm1', 'BOT').state, s.find('k', 'm1', 'BOT').turn], ['sent', 'T']);
  s.enqueue(record(2, {track: 'm1'}));
  assert.equal(s.find('k', 'm1', 'BOT').state, 'pending', 'what still waits goes first');
  assert.equal(s.find('k', null).state, 'sent', 'without a track key the running turn goes first');
  s.done('k', 'T');
  assert.equal(s.count('k'), 1);
  assert.equal(s.find('other', null), null);
});

test('a track key belongs to its source', t => {
  const s = open(t)();
  s.enqueue(record(1, {track: '5', source: 'BOT'}));
  assert.deepEqual([s.find('k', '5', 'OTHER'), s.find('k', '5', 'BOT').body.n], [null, 1]);
});

test('a full queue refuses a record and counts it', t => {
  const s = open(t)();
  s.bind('k', {app: 'codex'});
  for (let n = 0; n < 1000; n++) assert.ok(s.enqueue(record(n)));
  assert.equal(s.enqueue(record(1000)), null);
  assert.deepEqual([s.count('k'), s.key('k').dropped], [1000, 1]);
});

test('a key goes with its records and subscriptions', t => {
  const s = open(t)();
  s.bind('k', {app: 'codex', session: 'S'});
  s.enqueue(record(1));
  s.addSubscription('k', {node: 'CRON', events: 'daily', reason: null, track: null});
  s.unbind('k');
  assert.deepEqual([s.key('k'), s.count('k'), s.subscriptions('k')], [null, 0, []]);
});

test('keys come in pages, the last used first', t => {
  const s = open(t)();
  for (const [i, key] of ['a', 'b', 'c'].entries()) s.bind(key, {app: 'codex', usedAt: i});
  const first = s.keys({limit: 2});
  assert.deepEqual(first.rows.map(r => r.key), ['c', 'b']);
  assert.deepEqual(s.keys({limit: 2, cursor: first.cursor}).rows.map(r => r.key), ['a']);
  assert.throws(() => s.keys({cursor: 'x'}), {code: 'invalid_cursor'});
  assert.deepEqual(s.waiting(), [], 'only keys with records wait');
});

test('a file of an earlier version gets the new columns', t => {
  const dir = mkdtempSync(join(tmpdir(), 'router-old-')), file = join(dir, 'r.sqlite'), old = new DatabaseSync(file);
  old.exec("CREATE TABLE keys(key TEXT PRIMARY KEY, app TEXT NOT NULL, session TEXT, chat TEXT NOT NULL DEFAULT '{}', turn TEXT, createdAt INTEGER, next TEXT, nextApp TEXT, usedAt INTEGER NOT NULL DEFAULT 0, dropped INTEGER NOT NULL DEFAULT 0) STRICT; INSERT INTO keys(key, app, session) VALUES('k', 'codex', 'S'); CREATE TABLE leases(app TEXT PRIMARY KEY, node TEXT NOT NULL, lease TEXT NOT NULL, spec TEXT NOT NULL, off INTEGER NOT NULL DEFAULT 0) STRICT; INSERT INTO leases VALUES('codex', 'PROFILE', 'L', '{}', 0)");
  old.close();
  new Store(file).close();
  const s = new Store(file);
  t.after(() => { s.close(); rmSync(dir, {recursive: true, force: true}); });
  assert.deepEqual([s.key('k').session, s.key('k').lost, s.key('k').want, s.key('k').warned, s.leases().codex.own], ['S', 0, null, 0, '']);
  s.bind('k', {lost: 1});
  assert.equal(s.key('k').lost, 1);
});

test('a wish of an agent and what it is told survive a restart', t => {
  const make = open(t), a = make();
  a.bind('k', {app: 'codex', session: 'S', want: 'renew', notice: {size: '52MB', limit: '100MB'}, warned: 1});
  a.bind('quiet', {app: 'codex', session: 'Q'});
  a.close();
  const b = make(), {want, notice, warned} = b.key('k');
  assert.deepEqual([want, notice, warned, b.waiting()], ['renew', {size: '52MB', limit: '100MB'}, 1, ['k']]);
  b.bind('k', {notice: null});
  assert.equal(b.key('k').notice, null);
  b.forgetSessions('codex');
  assert.deepEqual([b.key('k').want, b.key('k').warned], [null, 0]);
});
