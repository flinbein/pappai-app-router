// The configuration as the form holds it, without a screen: text that may be wrong for a while, the configuration that it
// stands for, and the field that an error belongs to. A part that the user did not touch goes back exactly as it came, and
// what the form cannot show as fields is kept and edited as JSON.
import { isDeepStrictEqual as same } from 'node:util';
import { parseSize } from '@flinbein/pappai-agent-kit/config';
import { parseAge } from '../config.mjs';

const isObject = v => typeof v === 'object' && v !== null && !Array.isArray(v);
const only = (value, keys) => isObject(value) && Object.keys(value).every(k => keys.includes(k));
const pretty = value => JSON.stringify(value, null, 2);
export const toLines = text => text.split('\n').map(l => l.trim()).filter(Boolean);

/** A part of the configuration in the form: `raw` is what it was, null for a new one, `f` its fields. */
const hold = (codec, raw) => ({raw, f: codec.read(raw)});
const release = (codec, {raw, f}, wrong) => raw !== null && same(f, codec.read(raw)) ? raw : codec.write(f, wrong);
function parse(text, wrong) { try { return JSON.parse(text); } catch (e) { wrong('json', `This is not JSON: ${e.message}`); return undefined; } }

// ---- Conditions: what fields of an event or an input must be, as a list of {path, values}

const isScalar = v => v === null || ['string', 'number', 'boolean'].includes(typeof v);
const WORDS = {true: true, false: false, null: null};
/** What a word may mean: "5" is a text in the data of one APP and a number in another. */
function meanings(word) {
  if (Object.hasOwn(WORDS, word)) return [word, WORDS[word]];
  return String(Number(word)) === word && Number.isFinite(Number(word)) ? [word, Number(word)] : [word];
}
/**
 * Values with commas between them; one in quotes is a text, also with a comma in it. Null when the quotes are wrong.
 * was: what the text began as. Its values keep their types, and a new one takes them where it can.
 */
export function parseValues(text, was = []) {
  if (was.length && text === showValues(was)) return was;
  const types = new Set(was.map(v => typeof v));
  const values = [];
  for (let rest = text.trim(); rest;) {
    const quoted = /^"(?:[^"\\]|\\.)*"/.exec(rest)?.[0], word = quoted ?? /^[^,]*/.exec(rest)[0], after = rest.slice(word.length).trimStart();
    if (after && !after.startsWith(',')) return null;
    if (quoted) { try { values.push(JSON.parse(quoted)); } catch { return null; } } else if (word.trim()) { const all = meanings(word.trim()), fit = all.filter(v => types.has(typeof v)); values.push(...(fit.length ? fit : all)); }
    rest = after.slice(1).trim();
  }
  return values.filter((v, i) => values.indexOf(v) === i);
}
const showValue = v => typeof v === 'string' && (v === '' || /^\s|\s$|[,\n]|^"/.test(v)) ? JSON.stringify(v) : String(v);
const showValues = values => [...new Set(values.map(showValue))].join(', ');

/**
 * A schema as conditions {path, values: the text, was: the values in the schema}, or null when it says anything else. loose: it lets data through that has no such field, which
 * conditions never do.
 */
export function readConditions(schema) {
  const conditions = [];
  let loose = false;
  const walk = (s, path) => {
    if (only(s, ['const', 'enum']) && Object.keys(s).length === 1) {
      const values = 'const' in s ? [s.const] : s.enum;
      if (!path.length || !Array.isArray(values) || !values.length || !values.every(isScalar)) return false;
      conditions.push({path: path.join('.'), values: showValues(values), was: values});
      return true;
    }
    if (!only(s, ['type', 'properties', 'required']) || 'type' in s && s.type !== 'object' || !isObject(s.properties ?? {})) return false;
    const {properties = {}, required = []} = s, names = Object.keys(properties);
    if (!Array.isArray(required) || required.some(n => !names.includes(n)) || path.length && !names.length) return false;
    return names.every(n => { if (!required.includes(n)) loose = true; return !!n && !/[.\s]/.test(n) && walk(properties[n], [...path, n]); });
  };
  return walk(schema, []) ? {conditions, loose} : null;
}
export function writeConditions(conditions, wrong = () => {}) {
  const root = {properties: {}, required: []};
  conditions.forEach(({path, values, was}, i) => {
    const list = parseValues(values, was), names = path.trim().split('.');
    if (names.some(n => !n)) { wrong(`${i}:path`, 'Name the field, such as message.sender.id'); return; }
    if (!list?.length) { wrong(`${i}:values`, list ? 'Give the value that the field must have' : 'Put a comma between the values, and " around one that has a comma in it'); return; }
    let at = root;
    for (const n of names.slice(0, -1)) {
      if (at.properties[n] && !at.properties[n].properties) { wrong(`${i}:path`, 'Another condition already says what this field is'); return; }
      if (!Object.hasOwn(at.properties, n)) { at.properties[n] = {properties: {}, required: []}; at.required.push(n); }
      at = at.properties[n];
    }
    const last = names.at(-1);
    if (Object.hasOwn(at.properties, last)) { wrong(`${i}:path`, 'There is a condition for this field already'); return; }
    at.properties[last] = list.length === 1 ? {const: list[0]} : {enum: list};
    at.required.push(last);
  });
  return root;
}

// ---- Names of events or methods, each with its conditions: {json, list: [{name, json, conditions}]}. json: the text that
// stands for all of it, or for the schema of one name, when it does not fit into fields.

const plain = name => typeof name === 'string' && !name.startsWith('!');
function readName(name, schema) {
  if (schema === true || same(schema, {})) return {name, json: null, conditions: []};
  const found = readConditions(schema);
  return found && !found.loose ? {name, json: null, conditions: found.conditions} : {name, json: pretty(schema), conditions: []};
}
export const names = {
  read(raw) {
    if (raw === undefined) return {json: null, list: []};
    if (raw === true) return {json: null, list: [{name: '**', json: null, conditions: []}]};
    if (plain(raw)) return {json: null, list: [readName(raw, true)]};
    if (Array.isArray(raw) && raw.every(plain)) return {json: null, list: raw.map(n => readName(n, true))};
    if (isObject(raw)) return {json: null, list: Object.entries(raw).map(([n, schema]) => readName(n, schema))};
    return {json: pretty(raw), list: []};
  },
  write({json, list}, wrong) {
    if (json !== null) return parse(json, wrong);
    const out = {};
    list.forEach((entry, i) => {
      const name = entry.name.trim();
      if (!name) { wrong(`${i}:name`, 'Give the name or remove the line'); return; }
      if (Object.hasOwn(out, name)) { wrong(`${i}:name`, 'This name is in the list already'); return; }
      const problem = (key, message) => wrong(`${i}:${key}`, message);
      out[name] = entry.json !== null ? parse(entry.json, problem) ?? true : entry.conditions.length ? writeConditions(entry.conditions, problem) : true;
    });
    const all = Object.keys(out);
    if (!all.length) return undefined;
    return all.some(n => out[n] !== true) ? out : all.length === 1 ? all[0] : all;
  },
};

// ---- The other parts

/** What the lease of an agent lets it do with one node. */
export const access = {
  read(raw) {
    if (!only(raw, ['node', 'methods', 'events']) || typeof raw.node !== 'string') return {json: pretty(raw), node: '', methods: names.read(undefined), events: names.read(undefined)};
    return {json: null, node: raw.node, methods: names.read(raw.methods), events: names.read(raw.events)};
  },
  write({json, node, methods, events}, wrong) {
    if (json !== null) return parse(json, wrong);
    if (!node.trim()) wrong('node', 'Name the node');
    const m = names.write(methods, (k, message) => wrong(`methods:${k}`, message)), e = names.write(events, (k, message) => wrong(`events:${k}`, message));
    if (m === undefined && e === undefined && node.trim()) wrong('node', 'Name a method or an event of it, or remove this access');
    return {node: node.trim(), ...(m !== undefined ? {methods: m} : {}), ...(e !== undefined ? {events: e} : {})};
  },
};
const fileId = ({origin, key}) => JSON.stringify([origin, key]);
/** The file keys that the lease opens: {json, open: {[JSON of [origin, key]]: 'open' | 'open-r'}}. */
export const files = {
  read(raw) {
    const rules = raw === undefined ? [] : only(raw, ['open']) && Array.isArray(raw.open) ? raw.open : null;
    const fits = rules?.every(r => only(r, ['origin', 'key', 'action']) && typeof r.origin === 'string' && typeof r.key === 'string' && ['open', 'open-r'].includes(r.action));
    return fits && new Set(rules.map(fileId)).size === rules.length ? {json: null, open: Object.fromEntries(rules.map(r => [fileId(r), r.action]))} : {json: pretty(raw), open: {}};
  },
  write({json, open}, wrong) {
    if (json !== null) return parse(json, wrong);
    const rules = Object.entries(open).map(([id, action]) => { const [origin, key] = JSON.parse(id); return {origin, key, action}; });
    return rules.length ? {open: rules} : undefined;
  },
};
const LIMITS = ['maxTokens', 'maxSize', 'maxAge'];
export const rotate = {
  read: (raw = {}) => ({...Object.fromEntries(LIMITS.map(k => [k, String(raw[k] ?? '')])), renewFrom: raw.renewFrom === undefined ? '' : String(Number((raw.renewFrom * 100).toFixed(6)))}),
  write(f, wrong) {
    const out = {}, text = k => f[k].trim();
    if (text('maxTokens')) { out.maxTokens = Number(text('maxTokens')); if (!Number.isSafeInteger(out.maxTokens) || out.maxTokens < 1) wrong('maxTokens', 'A whole number, such as 200000'); }
    if (text('maxSize')) { out.maxSize = text('maxSize'); if (parseSize(out.maxSize) === null) wrong('maxSize', 'A size, such as 50MB'); }
    if (text('maxAge')) { out.maxAge = text('maxAge'); if (parseAge(out.maxAge) === null) wrong('maxAge', 'An age, such as 7d, 12h or 30m'); }
    const from = text('renewFrom').replace(/\s*%$/, '');
    if (from) { out.renewFrom = Number(from) / 100; if (!(out.renewFrom > 0 && out.renewFrom < 1)) wrong('renewFrom', 'A part of the limits in percent, such as 50'); }
    return Object.keys(out).length ? out : undefined;
  },
};
const flag = {read: v => v === undefined ? '' : v ? 'yes' : 'no', write: v => v === 'yes'};
const WORDY = ['app', 'model', 'effort', 'cwd'];
/** Programs of the agent: '' none, 'network' with the network of the router, 'offline' without. */
const exec = {read: raw => !raw ? '' : raw.network === false ? 'offline' : 'network', write: f => f === 'offline' ? {network: false} : true};
/** The settings of a new session. */
export const chat = {
  read: (raw = {}) => ({...Object.fromEntries([...WORDY, 'instructions'].map(k => [k, raw[k] ?? ''])), skills: (raw.skills ?? []).join('\n'),
    projectInstructions: flag.read(raw.project?.instructions), projectSkills: flag.read(raw.project?.skills)}),
  write(f) {
    const project = {...(f.projectInstructions ? {instructions: flag.write(f.projectInstructions)} : {}), ...(f.projectSkills ? {skills: flag.write(f.projectSkills)} : {})}, skills = toLines(f.skills);
    return {...Object.fromEntries(WORDY.filter(k => f[k].trim()).map(k => [k, f[k].trim()])), ...(f.instructions.trim() ? {instructions: f.instructions} : {}),
      ...(Object.keys(project).length ? {project} : {}), ...(skills.length ? {skills} : {})};
  },
};
const nodes = {read: raw => Array.isArray(raw) ? raw.join('\n') : raw ?? '', write: text => { const list = toLines(text); return list.length > 1 ? list : list[0] ?? ''; }};
const TRACK = ['absent', 'pending', 'processing'];
const track = {
  read: (raw = {}) => ({key: raw.key ?? '', absent: raw.absent ?? 'enqueue', pending: raw.pending ?? 'enqueue', processing: raw.processing ?? 'steer'}),
  write: f => ({...(f.key.trim() ? {key: f.key.trim()} : {}), ...Object.fromEntries(TRACK.map(k => [k, f[k]]))}),
};

// ---- Entries

export const toApp = (name, raw, uid = `app:${name}`) => ({uid, stored: name, raw, name: name ?? '', node: raw.node ?? '', rpc: (raw.lease?.rpc ?? []).map(r => hold(access, r)),
  files: hold(files, raw.lease?.files), exec: exec.read(raw.lease?.exec), rotate: hold(rotate, raw.rotate), transfer: raw.transfer ?? 'full'});
export const toRule = (raw, uid = `rule:${raw.id}`) => ({uid, raw, id: raw.id ?? '', node: hold(nodes, raw.node), events: hold(names, raw.events), key: raw.key ?? '', reason: raw.reason ?? '',
  track: hold(track, raw.track), batch: raw.batch?.key ?? '', chat: hold(chat, raw.chat)});
export const newAccess = () => ({raw: null, f: access.read({node: ''})});

function fromApp(a, wrong) {
  if (a.stored !== null && same(a, toApp(a.stored, a.raw, a.uid))) return a.raw;
  const rpc = a.rpc.map((r, i) => release(access, r, (k, message) => wrong(`rpc:${i}:${k}`, message))), opened = release(files, a.files, (k, message) => wrong(`files:${k}`, message));
  const limits = release(rotate, a.rotate, (k, message) => wrong(`rotate:${k}`, message)), was = a.raw.lease ?? {};
  if (!a.node.trim()) wrong('node', 'Choose the APP of an agent');
  if (a.exec && opened === undefined) wrong('exec', 'Programs need at least one folder');
  const {rpc: _, files: __, exec: ___, ...rest} = was;
  const lease = {...rest, ...(rpc.length || was.rpc ? {rpc} : {}), ...(opened !== undefined ? {files: opened} : {}), ...(a.exec ? {exec: a.exec === exec.read(was.exec) ? was.exec : exec.write(a.exec)} : {})};
  const {node: _n, lease: _l, rotate: _r, transfer, ...more} = a.raw;
  return {node: a.node.trim(), ...(Object.keys(lease).length || a.raw.lease ? {lease} : {}), ...(limits !== undefined ? {rotate: limits} : {}), ...(transfer !== undefined || a.transfer !== 'full' ? {transfer: a.transfer} : {}), ...more};
}
function fromRule(r, wrong) {
  if (r.raw.id !== undefined && same(r, toRule(r.raw, r.uid))) return r.raw;
  const node = release(nodes, r.node), events = release(names, r.events, (k, message) => wrong(`events:${k}`, message)), session = release(chat, r.chat), what = release(track, r.track);
  if (!r.id.trim()) wrong('id', 'Give the rule a name');
  if (!node?.length) wrong('node', 'Choose where the events come from');
  if (events === undefined && r.events.f.json === null) wrong('events:add', 'Name at least one event');
  if (!r.key.trim()) wrong('key', 'Give a template, such as tg:{{data.chatId}}');
  const {id: _, node: __, events: _e, key: _k, reason: _r, track: _t, batch: _b, chat: _c, ...more} = r.raw;
  return {id: r.id.trim(), node, events, key: r.key.trim(), ...(r.reason.trim() ? {reason: r.reason} : {}), ...(what ? {track: what} : {}), ...(r.batch.trim() ? {batch: {key: r.batch.trim()}} : {}),
    ...(session && Object.keys(session).length ? {chat: session} : {}), ...more};
}

/** @typedef {{apps: ReturnType<typeof toApp>[], rules: ReturnType<typeof toRule>[], chat: object, rotate: object}} Draft */
export function toDraft({apps = {}, defaults = {}, rules = []}) {
  const {rotate: limits, ...session} = defaults;
  return {apps: Object.entries(apps).map(([name, raw]) => toApp(name, raw)), rules: rules.map(r => toRule(r)), chat: hold(chat, session), rotate: hold(rotate, limits)};
}
/** @returns {{config: object, problems: {page: string, item?: string, key: string, message: string}[]}} problems: what no configuration can say; the keys are those of the fields */
export function fromDraft(draft) {
  const problems = [], apps = {}, ids = new Set();
  for (const a of draft.apps) {
    const name = a.name.trim(), wrong = (key, message) => problems.push({page: 'agents', item: a.uid, key: `${a.uid}:${key}`, message});
    if (!/^[\w-]{1,64}$/.test(name)) wrong('name', 'A name has letters, digits, - and _'); else if (Object.hasOwn(apps, name)) wrong('name', 'There is an agent with this name');
    apps[name] = fromApp(a, wrong);
  }
  const rules = draft.rules.map(r => {
    const wrong = (key, message) => problems.push({page: 'rules', item: r.uid, key: `${r.uid}:${key}`, message}), rule = fromRule(r, wrong);
    if (rule.id && ids.has(rule.id)) wrong('id', 'There is a rule with this name');
    ids.add(rule.id);
    return rule;
  });
  const limits = release(rotate, draft.rotate, (key, message) => problems.push({page: 'settings', key: `defaults:rotate:${key}`, message}));
  return {config: {apps, defaults: {...release(chat, draft.chat), ...(limits !== undefined ? {rotate: limits} : {})}, rules}, problems};
}

/**
 * Brings a draft that began with `base` over to a newer configuration: what the user did not touch is taken from there.
 * clash: somebody else has changed the same, and the user's stays.
 */
export function rebase(draft, base, next) {
  const from = toDraft(base), to = toDraft(next);
  let clash = false;
  const list = (mine, before, after) => {
    const old = new Map(before.map(x => [x.uid, x])), now = new Map(after.map(x => [x.uid, x])), had = new Set(mine.map(x => x.uid));
    const rows = new Map();
    for (const x of mine) {
      const was = old.get(x.uid);
      if (was && same(x, was)) { if (now.has(x.uid)) rows.set(x.uid, now.get(x.uid)); continue; }
      if (was && !same(was, now.get(x.uid)) && !same(x, now.get(x.uid))) clash = true;
      rows.set(x.uid, x);
    }
    for (const x of after) {
      if (had.has(x.uid)) continue;
      if (!old.has(x.uid)) rows.set(x.uid, x); else if (!same(x, old.get(x.uid))) clash = true;
    }
    // Their order, unless the user has changed it.
    const order = before.filter(x => had.has(x.uid)).map(x => x.uid), moved = !same(order, mine.filter(x => old.has(x.uid)).map(x => x.uid));
    if (moved) return [...rows.values()];
    const theirs = after.filter(x => rows.has(x.uid)).map(x => rows.get(x.uid));
    return [...theirs, ...[...rows.values()].filter(x => !now.has(x.uid))];
  };
  const part = (codec, mine, before, after) => {
    const f = {...after.f};
    for (const k of Object.keys(f)) if (!same(mine.f[k], before.f[k])) { if (!same(after.f[k], before.f[k]) && !same(after.f[k], mine.f[k])) clash = true; f[k] = mine.f[k]; }
    return {raw: after.raw, f};
  };
  const result = {apps: list(draft.apps, from.apps, to.apps), rules: list(draft.rules, from.rules, to.rules), chat: part(chat, draft.chat, from.chat, to.chat), rotate: part(rotate, draft.rotate, from.rotate, to.rotate)};
  return {draft: result, clash};
}

const CHAT = {project: 'projectInstructions'};
/** The field that a path of an error or a warning names: {page, item?, key}. */
export function placeOf(path, draft) {
  const [, top, name, ...rest] = String(path ?? '').split('/');
  if (top === 'apps') {
    const a = draft.apps.find(x => x.name.trim() === name);
    if (!a) return {page: 'agents', key: 'app:add'};
    const [field, sub, i] = rest;
    const key = field === 'rotate' ? `rotate:${sub ?? 'maxTokens'}` : field === 'transfer' ? 'transfer' : field !== 'lease' ? 'node' : sub === 'rpc' && a.rpc[i] ? `rpc:${i}:${a.rpc[i].f.json === null ? 'node' : 'json'}` : sub === 'exec' ? 'exec' : 'node';
    return {page: 'agents', item: a.uid, key: `${a.uid}:${key}`};
  }
  if (top === 'rules') {
    const r = draft.rules[name];
    if (!r) return {page: 'rules', key: 'rule:add'};
    const [field, sub] = rest;
    const key = {events: 'events:add', track: `track:${sub ?? 'absent'}`, batch: 'batch', chat: `chat:${CHAT[sub] ?? sub ?? 'app'}`}[field] ?? field ?? 'node';
    return {page: 'rules', item: r.uid, key: `${r.uid}:${key}`};
  }
  return top === 'defaults' ? {page: 'settings', key: name === 'rotate' ? `defaults:rotate:${rest[0] ?? 'maxTokens'}` : `defaults:${CHAT[name] ?? name ?? 'app'}`} : null;
}
