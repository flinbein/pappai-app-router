// agent.* of any number of APPs, with turns that end when the test says so.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { tidy } from '../src/tidy.mjs';
import { KeyWorker } from '../src/worker.mjs';
import { validateRouterConfig } from '../src/config.mjs';

export const error = (code, data) => Object.assign(new Error(code), {code, data});
export const flush = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };

export function fakeAgent() {
  const sessions = new Map(), calls = [], fails = [];
  let n = 0;
  const agent = {
    sessions, calls, onEvent: () => {}, state: {tokens: 10, window: 1000, size: 10}, lease: 'LEASE', renewed: 0, summary: 'SUMMARY',
    /** What can go over, and every move. during: a move waits for it. */
    formats: [], moves: [], during: null,
    /** The next call of a method fails with this error, or runs a function instead. */
    fail: (method, e, times = 1) => { for (let i = 0; i < times; i++) fails.push([method, e]); },
    inputs: () => calls.filter(c => c.method === 'send').map(c => c.input.input),
    named: name => calls.filter(c => c.method === name),
    end(session, status = 'completed', reason) {
      const s = sessions.get(session), {turn} = s;
      s.turn = null; s.turns.set(turn, status);
      agent.onEvent({session, turn, state: 'ended', status, ...(reason ? {error: reason} : {})});
    },
    async offer(from, session, to) {
      calls.push({app: from, method: 'offer', input: {session, to}});
      const i = fails.findIndex(([m]) => m === 'offer');
      if (i >= 0) throw fails.splice(i, 1)[0][1];
      return {tokens: agent.state.tokens, formats: agent.formats.map(level => ({level, format: level === 'history' ? 'history' : 'codex/openai', bytes: agent.state.size}))};
    },
    async move({from, session, format, to, input, signal}) {
      calls.push({app: to, method: 'move', input: {session, format, from, ...input}});
      const i = fails.findIndex(([m]) => m === 'move');
      if (i >= 0) throw fails.splice(i, 1)[0][1];
      await agent.during?.(signal);
      return agent.call(to, 'agent.session.create', input);
    },
    async call(app, method, input) {
      method = method.replace('agent.session.', '');
      calls.push({app, method, input});
      await null;
      const i = fails.findIndex(([m]) => m === method);
      if (i >= 0) { const [[, e]] = fails.splice(i, 1); if (typeof e !== 'function') throw e; const r = await e(input); if (r !== undefined) return r; }
      if (method === 'create') { const session = `S${++n}`; sessions.set(session, {app, turn: null, turns: new Map(), settings: input.settings, title: input.title, lease: input.lease}); return {session, mcp: []}; }
      const s = sessions.get(input.session);
      if (!s) throw error('agent.session_not_found');
      switch (method) {
        case 'send': {
          if (s.window) throw error('agent.session_in_use');
          if (input.turn === 'new') {
            if (s.turn) throw error('agent.busy', {turn: s.turn});
            s.turn = `T${++n}`;
            agent.onEvent({session: input.session, turn: s.turn, state: 'working'});
            return {turn: s.turn, started: true};
          }
          if (s.turn !== input.turn) throw error('agent.turn_ended');
          return {turn: s.turn, started: false};
        }
        case 'get': return {session: input.session, ...(s.window ? {window: true} : {}), usage: {tokens: agent.state.tokens, window: agent.state.window}, size: agent.state.size, turn: s.turn && {id: s.turn, state: 'working'}};
        case 'turn.get': if (s.turn === input.turn) return {turn: input.turn, state: 'working'}; if (!s.turns.has(input.turn)) throw error('agent.turn_not_found'); return {turn: input.turn, state: 'ended', status: s.turns.get(input.turn)};
        case 'handoff': if (s.turn) throw error('agent.busy', {turn: s.turn}); return {output: agent.summary};
        case 'compact':
          if (s.window) throw error('agent.session_in_use');
          if (s.turn) throw error('agent.busy', {turn: s.turn});
          s.turn = `T${++n}`;
          agent.onEvent({session: input.session, turn: s.turn, state: 'working'});
          return {turn: s.turn};
        case 'interrupt': if (s.turn) agent.end(input.session, 'interrupted'); return {};
        case 'history': { if (input.direction === 'forward') { const items = (s.items ?? []).slice(Number(input.from)); return {items, turns: {}, before: input.from, after: String((s.items ?? []).length)}; } const all = s.items ?? [], end = input.from === undefined ? all.length : Number(input.from), limit = input.limit ?? 50, start = Math.max(0, end - limit); return {items: all.slice(start, end), turns: {}, before: start ? String(start) : null, after: String(end)}; }
        case 'settings.set': s.settings = {...s.settings, ...input.settings}; return {};
        case 'rename': return {};
        case 'delete': sessions.delete(input.session); return {};
        default: throw new Error(method);
      }
    },
  };
  return agent;
}

/** A worker of the key "k" with a store, a fake agent and mocked time. */
export function workerWorld(t, {defaults = {}, chat = {}, apps = {codex: {node: 'PROFILE'}, claude: {node: 'OTHER'}}} = {}) {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000});
  const dir = mkdtempSync(join(tmpdir(), 'router-worker-')), store = new Store(join(dir, 'r.sqlite')), agent = fakeAgent();
  const config = validateRouterConfig({apps, defaults: {app: 'codex', ...defaults}});
  const changes = [], logs = [], workers = [], denied = new Set();
  const make = () => {
    const w = new KeyWorker({key: 'k', self: 'ROUTER', store, config: () => config, changed: (change, data) => changes.push([change, data.session]), log: m => logs.push(m),
      agent: {call: agent.call, offer: agent.offer, move: agent.move, node: app => app, discard: () => { void tidy({store, call: agent.call}); }, lease: () => agent.lease, renew: async () => { agent.renewed++; }, allowed: async (app, sub) => !denied.has(`${app}:${sub.events}`)}});
    workers.push(w);
    agent.onEvent = e => w.turn(e);
    return w;
  };
  t.after(() => { for (const w of workers) w.close(); store.close(); rmSync(dir, {recursive: true, force: true}); });
  store.bind('k', {app: 'codex', chat});
  const world = {tidy: () => tidy({store, call: agent.call}), store, agent, config, changes, logs, denied, make, worker: make(), session: () => store.key('k').session,
    put(n, {steer = false, absent = 'enqueue', source = 'BOT', batch = null, track = null, reason = 'r'} = {}) {
      store.enqueue({key: 'k', track, batch, source, absent, steer, body: {event: {from: source, name: 'msg', data: {n}}, rules: ['a'], reasons: {a: reason}}});
      world.worker.wake();
    },
    async tick(ms = 200) { await flush(); t.mock.timers.tick(ms); await flush(); },
    /** What reached the agent: the numbers of the events of every message. */
    sent: () => agent.inputs().map(i => { try { const m = JSON.parse(i); return m.events ? m.events.map(e => e.data.n) : Object.keys(m); } catch { return i; } }),
    restart() { world.worker.close(); store.recover(); world.worker = make(); world.worker.start(); }};
  return world;
}
