// Deletes sessions that no key needs any more. An agent APP may be away just then; the key does not wait for it.
const GONE = new Set(['agent.session_not_found', 'lease_revoked', 'pappai.lease_revoked', 'pappai.not_found']);

/** @param {{store: import('./store.mjs').Store, call(node: string, method: string, input: object): Promise<any>}} options */
export async function tidy({store, call}) {
  await Promise.all(store.orphans().map(async ({node, session}) => {
    try { await call(node, 'agent.session.delete', {session}); } catch (e) { if (!GONE.has(e.code)) return; }
    store.adopted(session);
  }));
}
