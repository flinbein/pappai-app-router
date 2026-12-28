// One lease from the router to each agent APP of the configuration. The agents in its sessions work with the rights of
// the router, narrowed by the lease.
import { isDeepStrictEqual } from 'node:util';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';

// What of it an agent may use at the moment is the decision of the methods.
const OWN = {node: '.', methods: 'router.agent.**'}, own = JSON.stringify(OWN);
const GONE = new Set(['pappai.not_found', 'pappai.lease_revoked']);
export const permission = rule => `This APP, and every team above it that limits permissions, needs ${JSON.stringify(rule)}`;

export class AppLeases {
  #runtime; #store; #self; #queue = Promise.resolve();
  constructor({runtime, store, self}) { this.#runtime = runtime; this.#store = store; this.#self = self; }

  /** The lease of an entry, null when there is none to work through. */
  id(app) { const l = this.#store.leases()[app]; return l && !l.off ? l.lease : null; }
  /** The entry of a lease, null for a lease that is not the router's. */
  app(lease) { return Object.entries(this.#store.leases()).find(([, l]) => l.lease === lease)?.[0] ?? null; }

  /** Throws when the entries cannot take the place of the present ones. */
  check(apps) {
    const now = this.#store.leases();
    for (const [app, {node}] of Object.entries(apps)) {
      if (now[app] && now[app].node !== node && this.#store.byApp(app).some(k => k.session || k.next)) {
        throw new MethodError('app_in_use', `/apps/${app}/node: sessions of this entry live in ${now[app].node}. Delete their keys, or add the new APP under another name and use router.sessions.switch`, {path: `/apps/${app}/node`});
      }
    }
  }

  /** Makes the leases fit the entries and returns warnings: {field, code, hint}. Calls run one after another. */
  apply(apps) {
    const run = this.#queue.then(async () => {
      const warnings = [];
      const attempt = async (app, node, work) => {
        try { await work(); } catch (e) {
          const denied = e.code === 'pappai.permission_denied';
          warnings.push({field: `/apps/${app}`, code: String(e.code ?? 'error').replace(/^pappai\./, ''), hint: denied ? permission({node, lease: true}) : e.message});
        }
      };
      for (const [app, lease] of Object.entries(this.#store.leases())) if (!Object.hasOwn(apps, app) && !lease.off) {
        await attempt(app, lease.node, async () => {
          await this.#runtime.call(lease.lease, '$.lifecycle.stop').catch(e => { if (!GONE.has(e.code)) throw e; });
          this.#store.setLease(app, {...lease, off: true});
        });
      }
      for (const [app, entry] of Object.entries(apps)) await attempt(app, entry.node, () => this.#fit(app, entry));
      return warnings;
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  async #fit(app, {node, lease: spec = {}}) {
    let now = this.#store.leases()[app];
    if (now && now.node !== node) {
      await this.#runtime.call(now.lease, '$.node.delete').catch(e => { if (!GONE.has(e.code)) throw e; });
      this.#store.setLease(app, null);
      now = undefined;
    }
    if (now) {
      try { await this.#runtime.call(now.lease, '$.lease.get'); } catch (e) {
        if (!GONE.has(e.code)) throw e;
        // Its sessions were deleted with it.
        this.#store.setLease(app, null);
        this.#store.forgetSessions(app);
        now = undefined;
      }
    }
    const rpc = [...(spec.rpc ?? []), OWN];
    if (!now) {
      const {id} = await this.#runtime.call(`${this.#self}/+`, '$.new.lease', {name: app, to: [node], delegate: 1, rpc, ...(spec.files !== undefined ? {files: spec.files} : {}), ...(spec.exec ? {exec: spec.exec} : {})});
      this.#store.setLease(app, {node, lease: id, spec, own});
      return;
    }
    if (now.own !== own || !isDeepStrictEqual(now.spec, JSON.parse(JSON.stringify(spec)))) {
      const change = (field, method, input) => isDeepStrictEqual(now.spec[field], spec[field]) && (field !== 'rpc' || now.own === own) ? null : this.#runtime.call(now.lease, method, input);
      const exec = () => change('exec', '$.lease.set', {exec: spec.exec ?? false});
      if (!spec.exec) await exec();
      await change('rpc', '$.permissions.set', {permissions: rpc});
      await change('files', '$.files.set', {files: spec.files ?? {open: []}});
      if (spec.exec) await exec();
    }
    if (now.off) await this.#runtime.call(now.lease, '$.lifecycle.start');
    this.#store.setLease(app, {node, lease: now.lease, spec, own});
  }
}
