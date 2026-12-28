import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppLeases } from '../src/leases.mjs';
import { Store } from '../src/store.mjs';

const OWN = {node: '.', methods: 'router.agent.**'};
const codex = (lease = {}) => ({codex: {node: 'PROFILE', lease}});

/** pappai as far as leases go. */
function setup(t, {refuse} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'router-leases-')), store = new Store(join(dir, 'r.sqlite'));
  t.after(() => { store.close(); rmSync(dir, {recursive: true, force: true}); });
  const nodes = new Map(), calls = [];
  const error = code => Object.assign(new Error(code), {code});
  const runtime = {async call(node, method, input = {}) {
    calls.push([node, method, input]);
    if (refuse?.(node, method, input)) throw error('pappai.permission_denied');
    if (method === '$.new.lease') { const id = `L${nodes.size + 1}`; nodes.set(id, {suspended: false}); return {id}; }
    const lease = nodes.get(node);
    if (!lease) throw error('pappai.not_found');
    if (method === '$.lease.get') return {...lease};
    if (method === '$.lifecycle.stop') lease.suspended = true;
    if (method === '$.lifecycle.start') lease.suspended = false;
    if (method === '$.node.delete') nodes.delete(node);
    return {};
  }};
  const leases = new AppLeases({runtime, store, self: 'ROUTER'});
  return {store, nodes, calls, leases, changes: () => calls.splice(0).filter(([, m]) => m !== '$.lease.get')};
}

test('every entry gets one lease, which lets its agents reach only their own methods of the router', async t => {
  const {leases, changes} = setup(t);
  const spec = {rpc: [{node: 'BOT', methods: 'telegram.message.send'}], files: {open: ['workspace']}, exec: true};
  assert.deepEqual(await leases.apply(codex(spec)), []);
  assert.deepEqual(changes(), [['ROUTER/+', '$.new.lease', {name: 'codex', to: ['PROFILE'], delegate: 1, rpc: [...spec.rpc, OWN], files: spec.files, exec: true}]]);
  assert.deepEqual([leases.id('codex'), leases.app('L1'), leases.app('L2')], ['L1', 'codex', null]);
  assert.deepEqual(await leases.apply(codex(spec)), []);
  assert.deepEqual(changes(), [], 'nothing changed');
});

test('a changed entry changes its lease', async t => {
  const {leases, changes} = setup(t);
  await leases.apply(codex({files: {open: ['a']}, exec: true}));
  changes();
  await leases.apply(codex({rpc: [{node: 'X', methods: true}], files: {open: ['b']}, exec: {network: false}}));
  assert.deepEqual(changes(), [['L1', '$.permissions.set', {permissions: [{node: 'X', methods: true}, OWN]}], ['L1', '$.files.set', {files: {open: ['b']}}], ['L1', '$.lease.set', {exec: {network: false}}]]);
  await leases.apply(codex({}));
  assert.deepEqual(changes(), [['L1', '$.lease.set', {exec: false}], ['L1', '$.permissions.set', {permissions: [OWN]}], ['L1', '$.files.set', {files: {open: []}}]], 'exec goes before the files that it needs');
});

test('an entry that goes is suspended and comes back with the same lease', async t => {
  const {leases, nodes, changes} = setup(t);
  await leases.apply(codex());
  changes();
  await leases.apply({});
  assert.deepEqual([changes(), leases.id('codex')], [[['L1', '$.lifecycle.stop', {}]], null]);
  await leases.apply({});
  assert.deepEqual(changes(), []);
  await leases.apply(codex());
  assert.deepEqual([changes(), leases.id('codex')], [[['L1', '$.lifecycle.start', {}]], 'L1']);
  nodes.get('L1').suspended = true;
  await leases.apply(codex());
  assert.deepEqual(changes(), [], 'a lease that the owner suspended stays so');
});

test('a lease that somebody deleted is made anew; its sessions are forgotten, their queues stay', async t => {
  const {leases, nodes, store} = setup(t);
  await leases.apply(codex());
  store.bind('k', {app: 'codex', session: 'S', turn: 'T'});
  store.bind('new', {app: 'codex'});
  store.enqueue({key: 'k', track: null, batch: null, source: 'BOT', absent: 'enqueue', body: {}});
  nodes.clear();
  nodes.set('other', {});
  await leases.apply(codex());
  assert.equal(leases.id('codex'), 'L2');
  assert.deepEqual([store.key('k').session, store.key('k').turn, store.key('k').lost, store.key('new').lost, store.count('k')], [null, null, 1, 0, 1]);
});

test('a missing permission is named, and the other entries still work', async t => {
  const {leases} = setup(t, {refuse: (_, method, input) => method === '$.new.lease' && input.to[0] === 'PROFILE'});
  const warnings = await leases.apply({...codex(), claude: {node: 'OTHER'}});
  assert.deepEqual(warnings.map(w => [w.field, w.code]), [['/apps/codex', 'permission_denied']]);
  assert.match(warnings[0].hint, /\{"node":"PROFILE","lease":true\}/);
  assert.deepEqual([leases.id('codex'), leases.id('claude')], [null, 'L1']);
});

test('the APP of an entry cannot change while sessions are bound to it', async t => {
  const {leases, store, changes} = setup(t);
  await leases.apply(codex());
  store.bind('k', {app: 'codex', session: 'S'});
  const next = {codex: {node: 'NEW', lease: {}}};
  assert.throws(() => leases.check(next), {code: 'app_in_use'});
  store.unbind('k');
  leases.check(next);
  changes();
  await leases.apply(next);
  assert.deepEqual(changes().map(([node, m]) => [node, m]), [['L1', '$.node.delete'], ['ROUTER/+', '$.new.lease']]);
});

test('a lease of an earlier version gets the methods of this one', async t => {
  const {leases, store, changes} = setup(t);
  await leases.apply(codex({rpc: [{node: 'X', methods: true}]}));
  store.setLease('codex', {...store.leases().codex, own: ''});
  changes();
  await leases.apply(codex({rpc: [{node: 'X', methods: true}]}));
  assert.deepEqual(changes(), [['L1', '$.permissions.set', {permissions: [{node: 'X', methods: true}, OWN]}]]);
  await leases.apply(codex({rpc: [{node: 'X', methods: true}]}));
  assert.deepEqual(changes(), []);
});
