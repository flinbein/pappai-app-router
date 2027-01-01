// The router with a stand-in for pappai and for the agents.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigStore } from '@flinbein/pappai-agent-kit/config';
import { validateRouterConfig } from '../src/config.mjs';
import { createRouter } from '../src/router.mjs';
import { Store } from '../src/store.mjs';
import { error, fakeAgent, flush } from './fake-agent.mjs';

export const rule = {id: 'new', node: 'BOT', events: 'msg.new', key: 'tg:{{data.chat}}', reason: 'A message.'};
export const CONFIG = {apps: {codex: {node: 'PROFILE', lease: {rpc: [{node: 'BOT', methods: 'msg.send'}]}}, claude: {node: 'OTHER'}}, defaults: {app: 'codex'}, rules: [rule]};

export async function setup(t, config = CONFIG, before = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'router-')), store = new Store(join(dir, 'r.sqlite')), agent = fakeAgent();
  const published = [], subscribed = [], denied = new Set(), leases = new Map(), state = {refuse: null};
  /** What the APPs say about moves, and the calls with streams. */
  const transfer = {status: {}, offer: null, streams: []};
  const callStreams = async (lease, node, method, input, {stdin, stdout}) => {
    transfer.streams.push({lease, node, method, input});
    if (stdout) { stdout.end('PACKAGE'); return {}; }
    let text = '';
    for await (const part of stdin) text += part;
    transfer.got = text;
    return agent.call(apps[node], 'agent.session.create', input);
  };
  const apps = {PROFILE: 'codex', OTHER: 'claude'};
  const runtime = {
    async call(node, method, input = {}) {
      if (method === '$.new.lease') { const id = `L${leases.size + 1}`; leases.set(id, {suspended: false}); return {id}; }
      if (method === '$.lease.get') { if (!leases.has(node)) throw error('pappai.not_found'); return leases.get(node); }
      if (method === 'agent.status') return {account: {state: 'ok', email: 'x@example.com'}, ...(transfer.status[node] ? {transfer: transfer.status[node]} : {})};
      if (method === 'agent.models') { if (!state.models) throw error('pappai.permission_denied'); return {models: state.models}; }
      if (method === 'agent.session.export') { if (!transfer.offer) throw error('pappai.not_found'); return transfer.offer; }
      if (method.startsWith('$.')) return {};
      return agent.call(apps[node], method, input);
    },
    check: async (a, {as, mode} = {}) => { const no = denied.has([as ?? 'ROUTER', a.type, a.node, a.method ?? a.event ?? ''].join(' ').trim()); return mode ? (no ? 'denied' : 'allowed') : !no; },
    subscribe: async list => { if (state.refuse?.(list)) throw error('pappai.invalid_input'); subscribed.push(list.map(s => s.id)); },
    publish: async (event, data) => { published.push([event, data]); },
  };
  const configs = new ConfigStore(join(dir, 'config.json'), {validate: validateRouterConfig});
  if (config) await configs.set({config});
  const logs = [], router = createRouter({runtime, self: 'ROUTER', config: configs, store, callStreams, log: m => logs.push(m)});
  const event = (name, from, data, ids) => router.onEvent({name, from, data, subscriptionIds: ids});
  agent.onEvent = d => { for (const app of ['codex', 'claude']) event('agent.session.turn', 'PROFILE', d, [`app:${app}`]); };
  t.after(() => { router.stop(); store.close(); rmSync(dir, {recursive: true, force: true}); });
  before({store, state, event, agent, runtime});
  await router.listen();
  await router.start();
  const call = (method, input = {}, ctx = {}) => Promise.resolve().then(() => router.methods[method](input, {call: {from: 'OWNER', ...ctx}}));
  const message = async chat => { event('msg.new', 'BOT', {chat}, ['rule:new']); await new Promise(r => setTimeout(r, 230)); await flush(); };
  const as = (session, lease = 'L1') => ({lease, tag: {session}});
  return {router, store, agent, transfer, published, subscribed, denied, leases, state, configs, call, event, message, as, logs};
}
