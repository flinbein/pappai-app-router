// What the router keeps: which session a key has, the accepted events that no turn has finished yet, the subscriptions
// of agents and the leases of the agent APPs. The history of a session stays with its agent APP.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';

const QUEUE_MAX = 1000, DELIVERIES_MAX = 3;
const FIELDS = ['app', 'session', 'chat', 'turn', 'createdAt', 'next', 'nextApp', 'usedAt', 'lost', 'want', 'notice', 'warned'];
const JSONS = new Set(['chat', 'notice']);
// What later versions added: [table, column, type].
const ADDED = [['keys', 'lost', 'INTEGER NOT NULL DEFAULT 0'], ['keys', 'want', 'TEXT'], ['keys', 'notice', 'TEXT'], ['keys', 'warned', 'INTEGER NOT NULL DEFAULT 0'], ['leases', 'own', "TEXT NOT NULL DEFAULT ''"]];
const parse = v => v === null ? null : JSON.parse(v);
const json = v => v === undefined || v === null ? null : JSON.stringify(v);

/** @typedef {{key: string, app: string, session: string | null, chat: object, turn: string | null, createdAt: number | null, next: string | null, nextApp: string | null, dropped: number, lost: 0 | 1, want: 'renew' | 'compact' | null, notice: object | null, warned: 0 | 1 | 2}} Key
 *  next: a session of nextApp that is about to take the place of `session`; createdAt stays when the session goes;
 *  lost: an earlier session went with its history, and the agent does not know it yet;
 *  want: what the agent asked for, to be done after its turn; notice: goes with the next events; warned: how many notices this session has got */
/** @typedef {{id: number, key: string, track: string | null, batch: string | null, source: string, absent: string, steer: boolean, body: object, state: 'pending' | 'sending' | 'sent', turn: string | null}} Record
 *  sending: no answer yet; sent: a part of the running turn; steer: only for the running turn, otherwise `absent` says what happens */

export class Store {
  #db; #cache = new Map();
  constructor(file) {
    mkdirSync(dirname(file), {recursive: true, mode: 0o700});
    this.#db = new DatabaseSync(file);
    this.#db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS keys(key TEXT PRIMARY KEY, app TEXT NOT NULL, session TEXT, chat TEXT NOT NULL DEFAULT '{}', turn TEXT, createdAt INTEGER, next TEXT, nextApp TEXT, usedAt INTEGER NOT NULL DEFAULT 0, dropped INTEGER NOT NULL DEFAULT 0) STRICT;
      CREATE TABLE IF NOT EXISTS records(id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, track TEXT, batch TEXT, source TEXT NOT NULL, absent TEXT NOT NULL, steer INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', turn TEXT) STRICT;
      CREATE TABLE IF NOT EXISTS subscriptions(id TEXT PRIMARY KEY, key TEXT NOT NULL, node TEXT NOT NULL, events TEXT NOT NULL, reason TEXT, track TEXT) STRICT;
      CREATE TABLE IF NOT EXISTS leases(app TEXT PRIMARY KEY, node TEXT NOT NULL, lease TEXT NOT NULL, spec TEXT NOT NULL, off INTEGER NOT NULL DEFAULT 0) STRICT;
      CREATE TABLE IF NOT EXISTS orphans(session TEXT PRIMARY KEY, node TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS records_by_key ON records(key, state, id); CREATE INDEX IF NOT EXISTS keys_by_session ON keys(session); CREATE INDEX IF NOT EXISTS keys_by_next ON keys(next);
      CREATE INDEX IF NOT EXISTS keys_by_use ON keys(usedAt, key); CREATE INDEX IF NOT EXISTS subscriptions_by_key ON subscriptions(key);`);
    for (const [table, column, type] of ADDED) if (!this.#db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)) this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  #sql(text) { let s = this.#cache.get(text); if (!s) this.#cache.set(text, s = this.#db.prepare(text)); return s; }

  /** All of the changes or none. */
  tx(run) {
    if (this.#db.isTransaction) return run();
    this.#db.exec('BEGIN IMMEDIATE');
    try { const r = run(); this.#db.exec('COMMIT'); return r; } catch (e) { this.#db.exec('ROLLBACK'); throw e; }
  }

  // ---- Keys

  #key(r) { if (!r) return null; const {usedAt: _, ...row} = r; return {...row, chat: JSON.parse(row.chat), notice: parse(row.notice)}; }
  /** @returns {Key | null} */
  key(key) { return this.#key(this.#sql('SELECT * FROM keys WHERE key = ?').get(key)); }
  /** The key whose present or next session this is. */
  keyOf(session) { return this.#key(this.#sql('SELECT * FROM keys WHERE session = ? OR next = ?').get(session, session)); }
  byApp(app) { return this.#sql('SELECT * FROM keys WHERE app = ? ORDER BY key').all(app).map(r => this.#key(r)); }
  /** Changes a key, or makes it; `app` is needed for a new one. */
  bind(key, patch) {
    const values = Object.entries(patch).map(([k, v]) => { if (!FIELDS.includes(k)) throw new Error(`Unknown field of a key: ${k}`); return [k, JSONS.has(k) ? json(v) : v]; });
    if (!this.#sql('SELECT 1 FROM keys WHERE key = ?').get(key)) this.#sql('INSERT INTO keys(key, app) VALUES(?, ?)').run(key, patch.app);
    if (values.length) this.#sql(`UPDATE keys SET ${values.map(([k]) => `${k} = ?`)} WHERE key = ?`).run(...values.map(([, v]) => v), key);
  }
  /** The sessions of an APP are gone; its keys, their queues and subscriptions stay. */
  forgetSessions(app) {
    this.tx(() => {
      for (const {key} of this.byApp(app)) this.requeue(key);
      this.#sql('UPDATE keys SET lost = CASE WHEN session IS NULL THEN lost ELSE 1 END, session = NULL, turn = NULL, want = NULL, notice = NULL, warned = 0 WHERE app = ?').run(app);
      this.#sql('UPDATE keys SET next = NULL, nextApp = NULL WHERE nextApp = ?').run(app);
    });
  }
  unbind(key) { for (const table of ['keys', 'records', 'subscriptions']) this.#sql(`DELETE FROM ${table} WHERE key = ?`).run(key); }
  drop(key, n = 1) { this.#sql('UPDATE keys SET dropped = dropped + ? WHERE key = ?').run(n, key); }
  /** One page of keys, the last used first. */
  keys({cursor, limit = 50} = {}) {
    let after = [Number.MAX_SAFE_INTEGER, ''];
    if (cursor !== undefined) {
      try { after = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch { after = null; }
      if (!Array.isArray(after) || !Number.isInteger(after[0]) || typeof after[1] !== 'string') throw new MethodError('invalid_cursor', 'The cursor is not from this list');
    }
    const found = this.#sql('SELECT * FROM keys WHERE (usedAt, key) < (?, ?) ORDER BY usedAt DESC, key DESC LIMIT ?').all(...after, limit + 1);
    const page = found.slice(0, limit), last = page.at(-1);
    return {rows: page.map(r => ({...this.#key(r), usedAt: r.usedAt})), ...(found.length > limit ? {cursor: Buffer.from(JSON.stringify([last.usedAt, last.key])).toString('base64url')} : {})};
  }

  totals() { const {total, dropped} = this.#sql('SELECT count(*) AS total, coalesce(sum(dropped), 0) AS dropped FROM keys').get(); return {total, dropped, undeleted: this.orphans().length}; }

  // ---- Sessions that no key needs, until their APP has deleted them

  orphan(node, session) { this.#sql('INSERT OR IGNORE INTO orphans(session, node) VALUES(?, ?)').run(session, node); }
  orphans() { return this.#sql('SELECT node, session FROM orphans').all().map(r => ({...r})); }
  adopted(session) { this.#sql('DELETE FROM orphans WHERE session = ?').run(session); }

  // ---- Records

  #record(r) { return r ? {...r, steer: !!r.steer, body: JSON.parse(r.body)} : null; }
  /** Its ID, or null when the queue of the key is full. */
  enqueue({key, track, batch, source, absent, steer = false, body}) {
    if (this.count(key) >= QUEUE_MAX) { this.drop(key); return null; }
    return Number(this.#sql('INSERT INTO records(key, track, batch, source, absent, steer, body) VALUES(?, ?, ?, ?, ?, ?, ?)').run(key, track, batch, source, absent, steer ? 1 : 0, JSON.stringify(body)).lastInsertRowid);
  }
  count(key) { return this.#sql("SELECT count(*) AS n FROM records WHERE key = ? AND state != 'sent'").get(key).n; }
  pending(key, limit) { return this.#sql("SELECT * FROM records WHERE key = ? AND state = 'pending' ORDER BY id LIMIT ?").all(key, limit).map(r => this.#record(r)); }
  /** Those that are meant for the running turn. */
  steering(key, limit) { return this.#sql("SELECT * FROM records WHERE key = ? AND state = 'pending' AND steer = 1 ORDER BY id LIMIT ?").all(key, limit).map(r => this.#record(r)); }
  /** There is no turn to join any more: every record does what its rule says about an absent original. */
  settle(key) {
    this.#sql("DELETE FROM records WHERE key = ? AND state = 'pending' AND steer = 1 AND absent = 'ignore'").run(key);
    this.#sql("UPDATE records SET steer = 0 WHERE key = ? AND state = 'pending' AND steer = 1").run(key);
  }
  sending(key) { return this.#sql("SELECT * FROM records WHERE key = ? AND state = 'sending' ORDER BY id").all(key).map(r => this.#record(r)); }
  /**
   * The last record of a source with this track key, one that still waits before one in a turn. Without a track key: the last record
   * of the session, one in a turn first. @returns {Record | null}
   */
  find(key, track, source = null) {
    return this.#record(this.#sql("SELECT * FROM records WHERE key = ? AND (? IS NULL OR (track = ? AND source = ?)) ORDER BY (state = 'pending') = (? IS NOT NULL) DESC, id DESC LIMIT 1").get(key, track, track, source, track));
  }
  /** After a start: nobody knows whether the agent got what an earlier process was sending. */
  recover() {
    this.tx(() => {
      for (const {id, body} of this.#sql("SELECT * FROM records WHERE state = 'sending'").all()) { this.replace(id, {...JSON.parse(body), repeated: true}); this.mark([id], {state: 'pending'}); }
    });
  }
  replace(id, body) { this.#sql('UPDATE records SET body = ? WHERE id = ?').run(JSON.stringify(body), id); }
  remove(id) { this.#sql('DELETE FROM records WHERE id = ?').run(id); }
  mark(ids, {state, turn = null}) { for (const id of ids) this.#sql('UPDATE records SET state = ?, turn = ? WHERE id = ?').run(state, turn, id); }
  /** The turn has ended, and with it the records that it had taken; without a turn: of every turn. */
  done(key, turn = null) { this.#sql("DELETE FROM records WHERE key = ? AND state = 'sent' AND (? IS NULL OR turn = ?)").run(key, turn, turn); }
  /** Nobody worked on these records to the end, in one turn or in all: they wait again, unless that happened too often. */
  requeue(key, turn = null) {
    return this.tx(() => {
      const found = this.#sql("SELECT * FROM records WHERE key = ? AND state = 'sent' AND (? IS NULL OR turn = ?)").all(key, turn, turn).map(r => this.#record(r));
      let tries = 0;
      for (const {id, body} of found) {
        const now = (body.tries ?? 0) + 1;
        tries = Math.max(tries, now);
        if (now >= DELIVERIES_MAX) { this.remove(id); this.drop(key); continue; }
        this.replace(id, {...body, repeated: true, tries: now});
        this.#sql("UPDATE records SET state = 'pending', turn = NULL, steer = 0 WHERE id = ?").run(id);
      }
      return tries;
    });
  }
  /** The keys that have something to do after a start. */
  waiting() { return this.#sql('SELECT key FROM records UNION SELECT key FROM keys WHERE turn IS NOT NULL OR next IS NOT NULL OR want IS NOT NULL').all().map(r => r.key); }

  // ---- Subscriptions of agents

  #subscription(r) { return {...r, node: JSON.parse(r.node), events: JSON.parse(r.events), track: parse(r.track)}; }
  subscriptions(key) { return (key === undefined ? this.#sql('SELECT * FROM subscriptions ORDER BY rowid').all() : this.#sql('SELECT * FROM subscriptions WHERE key = ? ORDER BY rowid').all(key)).map(r => this.#subscription(r)); }
  /** One page of them in the order in which they were made, of all keys or of one: {rows: [{key, app, …}], cursor?}. */
  subscriptionPage({key = null, cursor, limit = 50}) {
    const after = cursor === undefined ? 0 : Number(cursor);
    if (!Number.isSafeInteger(after) || after < 0) throw new MethodError('invalid_cursor', 'The cursor is not from this list');
    const found = this.#sql('SELECT s.rowid AS n, s.*, k.app FROM subscriptions s JOIN keys k ON k.key = s.key WHERE s.rowid > ? AND (? IS NULL OR s.key = ?) ORDER BY s.rowid LIMIT ?').all(after, key, key, limit + 1);
    const page = found.slice(0, limit);
    return {rows: page.map(({n: _, ...r}) => this.#subscription(r)), ...(found.length > limit ? {cursor: String(page.at(-1).n)} : {})};
  }
  addSubscription(key, {node, events, reason, track}) {
    const id = randomUUID();
    this.#sql('INSERT INTO subscriptions(id, key, node, events, reason, track) VALUES(?, ?, ?, ?, ?, ?)').run(id, key, JSON.stringify(node), JSON.stringify(events), reason ?? null, json(track));
    return {id};
  }
  deleteSubscription(key, id) { return this.#sql('DELETE FROM subscriptions WHERE key = ? AND id = ?').run(key, id).changes > 0; }
  clearSubscriptions(key) { this.#sql('DELETE FROM subscriptions WHERE key = ?').run(key); }

  // ---- Leases of the agent APPs

  /** spec: what the lease was last given; own: the rule of the router in it; off: the router itself has suspended it, because its entry is gone. */
  leases() { return Object.fromEntries(this.#sql('SELECT * FROM leases').all().map(({app, node, lease, spec, own, off}) => [app, {node, lease, spec: JSON.parse(spec), own, off: !!off}])); }
  setLease(app, value) {
    if (value === null) this.#sql('DELETE FROM leases WHERE app = ?').run(app);
    else this.#sql('INSERT OR REPLACE INTO leases(app, node, lease, spec, own, off) VALUES(?, ?, ?, ?, ?, ?)').run(app, value.node, value.lease, JSON.stringify(value.spec ?? {}), value.own ?? '', value.off ? 1 : 0);
  }
  close() { if (this.#db.isOpen) this.#db.close(); }
}
