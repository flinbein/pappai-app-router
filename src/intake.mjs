// From an event to a record in the queue of a key. The controller has already matched the event: its subscriptionIds
// name the rules, the subscriptions of agents and the agent APPs that it is for.
import { render } from './template.mjs';

const AGENT_EVENTS = ['agent.session.turn', 'agent.sessions.changed', 'agent.status.changed'];
const DATA_MAX = 256 * 1024;
const TRACK = {absent: 'enqueue', pending: 'enqueue', processing: 'steer'};

/** What the handler of the router subscribes to. */
export const subscriptionList = (config, store) => [
  ...config.rules.map(({id, node, events}) => ({id: `rule:${id}`, node, events})),
  ...Object.entries(config.apps).map(([app, {node}]) => ({id: `app:${app}`, node, events: AGENT_EVENTS})),
  ...store.subscriptions().map(({id, node, events}) => ({id: `sub:${id}`, node, events})),
];

export class Intake {
  #o; #queue = Promise.resolve();
  /**
   * @param {{store: import('./store.mjs').Store, config: () => object, allowed: (app: string, event: object) => Promise<boolean> | boolean,
   *   wake: (key: string) => void, log: (message: string) => void}} options allowed: whether the lease of an entry may receive an event
   */
  constructor(options) { this.#o = options; }

  /** Records of rules are stored before this returns; those of agents' subscriptions after a check, in the order of the events. */
  handle({name, from, data, subscriptionIds}) {
    const event = {from, name, data}, {store, config, log} = this.#o;
    const ids = kind => subscriptionIds.filter(id => id.startsWith(`${kind}:`)).map(id => id.slice(kind.length + 1));
    const byKey = new Map();
    const named = new Set(ids('rule'));
    for (const rule of config().rules) if (named.has(rule.id)) {
      const key = render(rule.key, event);
      if (key !== null) byKey.set(key, [...(byKey.get(key) ?? []), rule]);
    }
    for (const [key, rules] of byKey) this.#accept(key, rules, event);
    const subs = ids('sub');
    if (!subs.length) return Promise.resolve();
    const run = this.#queue.then(async () => {
      const found = Map.groupBy(store.subscriptions().filter(s => subs.includes(s.id) && !byKey.has(s.key)), s => s.key);
      for (const [key] of found) {
        const app = store.key(key)?.app;
        if (!app || !await this.#o.allowed(app, event)) continue;
        // The agent may have dropped it in the meantime.
        const still = store.subscriptions(key).filter(s => subs.includes(s.id));
        if (still.length) this.#accept(key, still.map(s => ({...s, track: {...TRACK, ...s.track}})), event);
      }
    });
    this.#queue = run.catch(e => log(`an event for an agent was lost: ${e.code ?? e.message}`));
    return this.#queue;
  }

  #accept(key, rules, event) {
    const {store, config, wake, log} = this.#o;
    const choices = new Map();
    for (const rule of rules) {
      const track = rule.track.key === undefined ? null : render(rule.track.key, event);
      if (rule.track.key !== undefined && track === null) continue;
      const found = store.find(key, track);
      const state = found ? (found.state === 'pending' ? 'pending' : 'processing') : 'absent';
      // Without a track key a running turn counts, also one that somebody else started.
      const seen = track === null && store.key(key)?.turn ? 'processing' : state;
      const choice = {track, found, action: rule.track[seen], absent: rule.track.absent, rules: []};
      const id = JSON.stringify([track, choice.action]);
      if (!choices.has(id)) choices.set(id, choice);
      choices.get(id).rules.push(rule);
    }
    if (choices.size > 1) { log(`track_conflict: rules ${rules.map(r => r.id).join(', ')} want different things for one event`); return; }
    const [choice] = choices.values();
    if (!choice || choice.action === 'ignore') return;
    const {track, found, action, absent, rules: used} = choice;
    if (action === 'remove') { store.remove(found.id); return; }
    if (JSON.stringify(event.data ?? null).length > DATA_MAX) { store.drop(key); log(`an event of ${event.from} is too large and was dropped`); return; }
    const body = {event, rules: used.map(r => r.id), reasons: Object.fromEntries(used.map(r => [r.id, r.reason ?? null]))};
    if (action === 'replace') { store.replace(found.id, body); wake(key); return; }
    const [{chat = {}, batch}] = used, now = Date.now();
    store.bind(key, store.key(key) ? {usedAt: now} : {app: chat.app ?? config().defaults.app, chat, usedAt: now});
    const id = store.enqueue({key, track, batch: batch ? render(batch.key, event) : null, source: event.from, absent, steer: action === 'steer', body});
    if (id === null) log(`the queue of a key is full: an event of ${event.from} was dropped`);
    wake(key);
  }
}
