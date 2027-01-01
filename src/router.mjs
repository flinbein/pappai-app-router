// The router: its methods, and the way of an event to the worker of its key.
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { callStreams as startCall, carry, HISTORY } from '@flinbein/pappai-agent-kit/transfer';
import { checkChat, checkTrack, rotateOf, validateRouterConfig } from './config.mjs';
import { Intake, subscriptionList } from './intake.mjs';
import { AppLeases, permission } from './leases.mjs';
import { fullest, measure, noticesDue, shown } from './rotation.mjs';
import { matchesTemplate } from './template.mjs';
import { tidy } from './tidy.mjs';
import { KeyWorker } from './worker.mjs';

const SUBSCRIPTIONS_MAX = 50, STATUS_MS = 5000, TIDY_MS = 60_000;
const denied = message => new MethodError('permission_denied', message);
/** The names of an event selector that can be checked before an event comes: those without a wildcard. */
const plainNames = events => (typeof events === 'string' ? [events] : Array.isArray(events) ? events : Object.keys(Object(events))).filter(n => typeof n === 'string' && !n.includes('*'));
const nodesOf = node => (Array.isArray(node) ? node : [node]).filter(n => typeof n === 'string');
/** The input of a method is no configuration. */
const asInput = run => { try { return run(); } catch (e) { throw e.code === 'invalid_config' ? new MethodError('invalid_input', e.message, e.data) : e; } };

/**
 * @param {{runtime: object, self: string, config: import('@flinbein/pappai-agent-kit/config').ConfigStore, store: import('./store.mjs').Store, callStreams?: typeof startCall, log?: (message: string) => void}} options
 */
export function createRouter({runtime, self, config, store, callStreams = startCall, log = m => console.error(m)}) {
  const leases = new AppLeases({runtime, store, self}), workers = new Map();
  const settings = () => config.get().config;
  let stopped = false, leaseWarnings = [], deaf = [];
  store.recover();

  // ---- The agent APPs

  let tidying;
  const clean = async () => {
    clearTimeout(tidying);
    await tidy({store, call: runtime.call});
    if (stopped || !store.orphans().length) return;
    clearTimeout(tidying);
    tidying = setTimeout(() => void clean(), TIDY_MS);
    tidying.unref();
  };
  const nodeOf = app => settings().apps[app]?.node ?? store.leases()[app]?.node;
  const agent = {
    node: nodeOf,
    discard: () => void clean(),
    call(app, method, input) {
      const node = nodeOf(app);
      if (!node) throw new MethodError('lease_missing', 'This entry is not in the configuration');
      return runtime.call(node, method, input);
    },
    lease: app => leases.id(app),
    /** What of a session one entry can give and another one takes. */
    async offer(from, session, to) {
      const [{tokens = 0, formats}, {transfer}] = await Promise.all([agent.call(from, 'agent.session.export', {session}), agent.call(to, 'agent.status', {})]);
      return {tokens, formats: formats.filter(f => transfer?.takes.includes(f.format)).map(({format, bytes}) => ({level: format === HISTORY ? 'history' : 'full', format, bytes}))};
    },
    /** The package only passes through: nothing of it is kept here. */
    move: ({from, session, format, to, input, signal}) => carry({signal,
      read: (stdout, signal) => callStreams(null, nodeOf(from), 'agent.session.export', {session, format}, {stdout, signal}),
      take: (stdin, signal) => callStreams(null, nodeOf(to), 'agent.session.import', input, {stdin, signal})}),
    renew: async () => { leaseWarnings = await leases.apply(settings().apps); },
    /** Whether a subscription may bring anything through the lease of an entry. */
    async allowed(app, {node, events}) {
      const as = leases.id(app);
      if (!as) return false;
      return (await Promise.all(nodesOf(node).flatMap(n => plainNames(events).map(event => mayReceive(n, event, as))))).every(Boolean);
    },
  };
  const mayReceive = async (node, event, as) => {
    try { return await runtime.check({type: 'event', node: node === '.' ? self : node, event}, {...(as ? {as} : {}), mode: 'withoutData'}) !== 'denied'; } catch { return false; }
  };

  // ---- Keys

  let refused = false;
  const changed = (change, data) => {
    runtime.publish('router.sessions.changed', {key: data.key, change, app: data.app, session: data.session})
      .catch(e => { if (!refused) log(`router.sessions.changed was not published: ${e.code}`); refused = true; });
  };
  const worker = key => {
    let w = workers.get(key);
    if (!w) workers.set(key, w = new KeyWorker({key, self, store, config: settings, agent, changed, log}));
    return w;
  };
  const row = key => { const r = store.key(key); if (!r) throw new MethodError('key_not_found', 'No such key'); return r; };
  const intake = new Intake({store, config: settings, log, wake: key => { if (!stopped) worker(key).wake(); },
    allowed: (app, {from, name, data}) => { const as = leases.id(app); return as !== null && runtime.check({type: 'event', node: from, event: name, data}, {as}); }});

  /** Subscriptions are replaced one change at a time: the last one must win. */
  let changing = Promise.resolve();
  const exclusive = run => { const done = changing.then(run); changing = done.catch(() => {}); return done; };
  const subscribe = async (c = settings(), extra = []) => { await runtime.subscribe([...subscriptionList(c, store), ...extra]); deaf = []; };
  const command = async (key, run) => {
    row(key);
    try { return await run(worker(key)) ?? {}; } finally { await exclusive(() => subscribe()); }
  };

  // ---- What the configuration lacks

  async function warningsOf(c) {
    const warnings = [], checks = [];
    const need = (field, rule, check) => checks.push(check.catch(() => false).then(ok => { if (!ok) warnings.push({field, code: 'permission_denied', hint: permission(rule)}); }));
    const call = async (node, method) => await runtime.check({type: 'call', node, method}, {mode: 'withoutData'}) !== 'denied';
    for (const [name, {node, lease}] of Object.entries(c.apps)) {
      need(`/apps/${name}`, {node, lease: true, methods: 'agent.**', events: 'agent.**'}, Promise.all([runtime.check({type: 'lease', node}), call(node, 'agent.session.send'), mayReceive(node, 'agent.session.turn')]).then(all => all.every(Boolean)));
      (lease?.rpc ?? []).forEach((rule, i) => {
        const methods = rule?.deny ? [] : plainNames(rule?.methods);
        for (const n of nodesOf(rule?.node)) if (methods.length) need(`/apps/${name}/lease/rpc/${i}`, {node: n, methods: methods.length === 1 ? methods[0] : methods}, Promise.all(methods.map(m => call(n === '.' ? self : n, m))).then(all => all.every(Boolean)));
      });
    }
    c.rules.forEach((rule, i) => {
      const names = plainNames(rule.events);
      for (const node of nodesOf(rule.node)) if (names.length) need(`/rules/${i}`, {node, events: names.length === 1 ? names[0] : names}, Promise.all(names.map(n => mayReceive(node, n))).then(all => all.every(Boolean)));
    });
    await Promise.all(checks);
    return warnings.sort((a, b) => a.field < b.field ? -1 : 1);
  }
  const merged = (found, more) => [...found, ...more.filter(w => !found.some(f => f.field === w.field))];

  async function appState(name, {node}) {
    const lease = store.leases()[name];
    const state = !lease ? 'missing' : await runtime.call(lease.lease, '$.lease.get').then(l => l.suspended ? 'suspended' : 'ok', () => 'missing');
    let timer;
    const late = new Promise(r => { timer = setTimeout(r, STATUS_MS, 'no_answer'); });
    const account = await Promise.race([late, runtime.call(node, 'agent.status').then(s => s.account?.state ?? 'unknown', e => String(e.code ?? 'error').replace(/^pappai\./, ''))]);
    clearTimeout(timer);
    return {node, lease: lease?.lease ?? null, state, account};
  }

  async function describe(r) {
    const state = r.session ? await runtime.call(nodeOf(r.app), 'agent.session.get', {session: r.session}).catch(() => ({})) : {};
    const {problem, renewing} = workers.get(r.key) ?? {};
    return {key: r.key, app: r.app, session: r.session, turn: r.turn, ...(state.usage ? {usage: state.usage} : {}), ...(state.size !== undefined ? {size: state.size} : {}),
      ...(state.updatedAt !== undefined ? {updatedAt: state.updatedAt} : {}), ...(r.session && r.createdAt ? {createdAt: r.createdAt} : {}), ...(r.lost ? {lost: true} : {}), ...(renewing ? {renewing} : {}), queued: store.count(r.key), ...(r.dropped ? {dropped: r.dropped} : {}), ...(problem ? {problem} : {})};
  }

  /** The key of the agent that calls. Its lease is known to the controller; the holder of the lease named the session. */
  function caller({call}) {
    const app = call.lease && leases.app(call.lease), session = call.tag?.session;
    const r = app && session ? store.keyOf(session) : null;
    if (!r || (r.session === session ? r.app : r.nextApp) !== app) throw denied('Only the agent of a session of this router may call this');
    return {...r, app, session, ready: r.session === session};
  }
  /** How full the session of an agent is, and whether it may ask for a new one. state: null when its APP does not say. */
  function fullness({app, createdAt, want, ready}, state) {
    const rotate = rotateOf(settings(), app), all = measure(state ?? {}, ready ? createdAt : null, rotate, Date.now()), top = fullest(all);
    const [context, size, age] = all.map(({show: [used, limit]}) => ({used, limit})), {tokens, window} = state?.usage ?? {};
    return {rotate, top, fields: {...(state?.usage ? {context: {tokens, limit: context.limit, ...(window ? {window} : {})}} : {}), ...(state ? {size} : {}), age,
      renew: rotate.renewFrom === undefined ? 'disabled' : want === 'renew' ? 'asked' : ready && noticesDue(top, rotate) ? 'available' : 'not_due'}};
  }
  const stateOf = ({app, session}) => runtime.call(nodeOf(app), 'agent.session.get', {session});
  /** Notes what an agent wants to be done with its session after the turn. */
  const ask = ({key, ready}, want) => {
    if (!ready) throw new MethodError('session_not_ready', 'This session still reads the summary of the earlier one');
    worker(key).ask(want);
    return {when: 'after this turn'};
  };
  const dropSubscription = async (key, id, missing) => {
    if (!store.deleteSubscription(key, id)) throw new MethodError('subscription_not_found', missing);
    await subscribe();
    return {};
  };
  const publicSubscription = ({id, node, events, reason, track}) => ({id, node, events, ...(reason !== null ? {reason} : {}), ...(track ? {track} : {})});

  const methods = {
    'router.status': async () => {
      const {config: c, version} = config.get();
      const [states, warnings] = await Promise.all([Promise.all(Object.entries(c.apps).map(async ([name, entry]) => [name, await appState(name, entry)])), warningsOf(c)]);
      const waiting = [...workers].filter(([, w]) => w.problem).map(([key, w]) => ({key, ...w.problem, queued: store.count(key)}));
      return {apps: Object.fromEntries(states), sessions: {...store.totals(), waiting}, warnings: merged([...deaf, ...warnings], leaseWarnings), configVersion: version};
    },
    'router.config.get': () => config.get(),
    'router.config.set': ({config: next, baseVersion, strict = false}) => exclusive(async () => {
      const c = validateRouterConfig(next);
      leases.check(c.apps);
      const warnings = await warningsOf(c);
      if (strict && warnings.length) throw new MethodError('invalid_config', warnings.map(w => `${w.field}: ${w.hint}`).join('; '), {warnings});
      // The controller checks the nodes, names and schemas of the rules.
      try { await subscribe(c); } catch (e) {
        if (e.code !== 'pappai.invalid_input') throw e;
        throw new MethodError('invalid_config', `/rules: ${e.message}`, {path: '/rules'});
      }
      let version;
      try { ({version} = await config.set({config: next, baseVersion})); } catch (e) { await subscribe(); throw e; }
      leaseWarnings = await leases.apply(c.apps);
      for (const w of workers.values()) w.retry();
      return {version, warnings: merged(warnings, leaseWarnings)};
    }),
    'router.sessions.list': async ({cursor, limit}) => {
      const page = store.keys({cursor, limit});
      return {sessions: await Promise.all(page.rows.map(describe)), ...(page.cursor ? {cursor: page.cursor} : {})};
    },
    'router.sessions.get': async ({key}) => { const r = row(key); return {...await describe(r), chat: r.chat, subscriptions: store.subscriptions(key).map(publicSubscription)}; },
    'router.sessions.history': async ({key, ...page}) => {
      const {app, session} = row(key);
      if (!session) return {session, items: [], turns: {}, before: null, after: null};
      return {session, ...await runtime.call(nodeOf(app), 'agent.session.history', {session, ...page})};
    },
    'router.sessions.interrupt': async ({key}) => {
      const {app, session, turn} = row(key);
      if (!turn) return {interrupted: false};
      await runtime.call(nodeOf(app), 'agent.session.interrupt', {session});
      return {interrupted: true};
    },
    'router.sessions.subscriptions.list': page => {
      const {rows, cursor} = store.subscriptionPage(page);
      return {subscriptions: rows.map(s => ({key: s.key, app: s.app, ...publicSubscription(s)})), ...(cursor ? {cursor} : {})};
    },
    'router.sessions.subscriptions.delete': input => exclusive(() => dropSubscription(input.key, input.id, 'No such subscription of this key')),
    'router.sessions.clear': ({key, handoff}) => command(key, async w => { await w.clear({handoff}); }),
    'router.sessions.switch': async ({key, app, model}) => {
      if (!Object.hasOwn(settings().apps, app)) throw new MethodError('app_not_found', 'No such entry in `apps`');
      // An agent APP takes any name, and its list need not be whole.
      const listed = model === undefined ? null : await runtime.call(nodeOf(app), 'agent.models', {}).then(({models}) => models.some(m => m.id === model), () => null);
      const result = await command(key, w => w.switchTo(app, {model}));
      return listed === false ? {...result, warnings: [{field: '/model', code: 'model_not_listed', hint: `The agent does not list the model ${JSON.stringify(model)}. If its turns fail, choose another one: see agent.models`}]} : result;
    },
    'router.sessions.delete': ({key}) => command(key, async w => { await w.remove(); w.close(); if (workers.get(key) === w) workers.delete(key); }),
    'router.chat.send': ({key, text, chat}) => {
      const {apps, defaults} = settings(), r = store.key(key), usedAt = Date.now();
      if (chat) asInput(() => checkChat(chat, '/chat', apps));
      const app = chat?.app ?? defaults.app;
      if (!r && !app) throw new MethodError('invalid_input', 'Name an entry of `apps` in `chat.app`', {path: '/chat/app'});
      store.bind(key, r ? {usedAt, ...(chat && !r.session ? {chat, ...(chat.app ? {app} : {})} : {})} : {app, chat: chat ?? {}, usedAt});
      if (store.enqueue({key, track: null, batch: null, source: 'chat', absent: 'enqueue', steer: !!r?.turn, body: {text}}) === null) throw new MethodError('queue_full', 'Too many messages wait for this session');
      worker(key).wake();
      return {key, queued: store.count(key)};
    },
    'router.agent.me': async (_, ctx) => {
      const me = caller(ctx), {key, app, session} = me, state = await stateOf(me).catch(() => null);
      return {key, app, session, rules: settings().rules.filter(r => matchesTemplate(r.key, key)).map(({id, reason}) => ({id, ...(reason ? {reason} : {})})), subscriptions: store.subscriptions(key).map(publicSubscription), ...fullness(me, state).fields};
    },
    'router.agent.renew': async (_, ctx) => {
      const me = caller(ctx);
      if (rotateOf(settings(), me.app).renewFrom === undefined) throw new MethodError('renew_not_allowed', 'The router renews the sessions of this entry only by itself');
      if (me.ready) {
        const {rotate, top} = fullness(me, await stateOf(me));
        if (!noticesDue(top, rotate)) throw new MethodError('renew_not_due', `The session is not full enough: ${JSON.stringify(shown(top))}, and it may be renewed from ${rotate.renewFrom} of a limit`, {...shown(top), renewFrom: rotate.renewFrom});
      }
      // The key may have got another session while its APP was asked.
      return ask(caller(ctx), 'renew');
    },
    'router.agent.compact': (_, ctx) => ask(caller(ctx), 'compact'),
    'router.agent.subscriptions.list': (_, ctx) => ({subscriptions: store.subscriptions(caller(ctx).key).map(publicSubscription)}),
    'router.agent.subscriptions.add': ({node, events, reason = null, track = null}, ctx) => exclusive(async () => {
      const {key, app} = caller(ctx);
      if (track) asInput(() => checkTrack(track, '/track'));
      if (store.subscriptions(key).length >= SUBSCRIPTIONS_MAX) throw new MethodError('too_many_subscriptions', `A session has at most ${SUBSCRIPTIONS_MAX} subscriptions`);
      const names = plainNames(events), nodes = nodesOf(node);
      for (const n of nodes) for (const e of names) {
        if (!await mayReceive(n, e, leases.id(app))) throw denied(`The lease of this session may not receive ${e} of ${n}`);
        if (!await mayReceive(n, e)) throw denied(`The router may not receive ${e} of ${n}`);
      }
      // Tried first: one that the controller refuses would stop all others at the next start.
      try { await subscribe(settings(), [{id: 'new', node, events}]); } catch (e) { throw e.code === 'pappai.invalid_input' ? new MethodError('invalid_input', e.message) : e; }
      if (!store.key(key)) throw denied('This session is gone');
      const added = store.addSubscription(key, {node, events, reason, track});
      await subscribe();
      return added;
    }),
    'router.agent.subscriptions.delete': ({id}, ctx) => exclusive(() => dropSubscription(caller(ctx).key, id, 'No such subscription of this session')),
  };

  return {
    methods,
    onEvent(event) {
      if (stopped) return;
      const {name, data, subscriptionIds} = event;
      const from = subscriptionIds.filter(id => id.startsWith('app:')).map(id => id.slice(4));
      if (from.length) {
        if (name === 'agent.status.changed') { for (const [key, w] of workers) if (from.includes(store.key(key)?.app)) w.retry(); void clean(); }
        else {
          const r = typeof data?.session === 'string' ? store.keyOf(data.session) : null;
          if (r && from.includes(r.session === data.session ? r.app : r.nextApp)) {
            if (name === 'agent.session.turn') worker(r.key).turn(data);
            else if (name === 'agent.sessions.changed') { if (data.change === 'deleted') worker(r.key).gone(data.session); else worker(r.key).updated(data.session); }
          }
        }
      }
      void intake.handle(event);
    },
    /** From here on events come. */
    listen: () => exclusive(() => subscribe().catch(e => {
      log(`the router receives no events: ${e.code ?? e.name}`);
      deaf = [{field: '/rules', code: String(e.code ?? 'error').replace(/^pappai\./, ''), hint: `The router receives no events: ${e.message}`}];
    })),
    /** Goes on with what an earlier process left. */
    async start() {
      await exclusive(async () => { leaseWarnings = await leases.apply(settings().apps); });
      for (const key of store.waiting()) worker(key).start();
      void clean();
    },
    stop() { stopped = true; clearTimeout(tidying); for (const w of workers.values()) w.close(); },
  };
}
