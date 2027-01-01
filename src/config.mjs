// The configuration of the router: the agent APPs with their leases, defaults of a session, and rules from events to sessions.
import { parseSize, sessionSettings } from '@flinbein/pappai-agent-kit/config';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { validTemplate } from './template.mjs';

const isObject = v => typeof v === 'object' && v !== null && !Array.isArray(v);
const NAME = /^[\w-]{1,64}$/;
const ACTIONS = {absent: ['enqueue', 'ignore'], pending: ['enqueue', 'replace', 'remove', 'ignore'], processing: ['enqueue', 'steer', 'ignore']};
export const TRACK = {absent: 'enqueue', pending: 'enqueue', processing: 'steer'};
const ROTATE = {maxTokens: 200000, maxSize: '50MB', maxAge: '7d'};
/** How much of a session may come to another APP, the most complete first. */
export const LEVELS = ['full', 'history', 'handoff'];
const SETTINGS = ['model', 'effort', 'instructions', 'cwd', 'project', 'skills'];
const UNITS = {m: 60e3, h: 3600e3, d: 86400e3};

/** Milliseconds of "7d", "12h" or "30m"; null when it is not an age. */
export function parseAge(value) {
  const m = typeof value === 'string' && /^([1-9]\d{0,5})([mhd])$/.exec(value);
  return m ? Number(m[1]) * UNITS[m[2]] : null;
}

/** The fields of a chat that the agent APP takes as the settings of a session. */
export const chatSettings = chat => Object.fromEntries(SETTINGS.filter(k => chat[k] !== undefined).map(k => [k, chat[k]]));

const fail = (path, message) => { throw new MethodError('invalid_config', `${path || 'The configuration'}: ${message}`, {path}); };
const fields = (value, path, allowed) => {
  if (!isObject(value)) fail(path, 'expected an object');
  for (const k of Object.keys(value)) if (!allowed.includes(k)) fail(`${path}/${k}`, 'unknown field');
  return value;
};
const text = (value, path) => { if (typeof value !== 'string' || !value) fail(path, 'expected a non-empty string'); };
const template = (value, path) => { if (!validTemplate(value)) fail(path, 'expected a template such as "tg:{{data.chatId}}"; it reads data.…, from and name'); };

/** What a chat may say: {app, model, effort, instructions, cwd, project, skills}. */
export function checkChat(value, path, apps, extra = []) {
  fields(value, path, ['app', ...SETTINGS, ...extra]);
  if (value.app !== undefined && !Object.hasOwn(apps, value.app)) fail(`${path}/app`, 'no such entry in apps');
  try { sessionSettings({}, chatSettings(value)); } catch (e) { fail(path + (e.data?.path ?? '').replace(/^\/settings/, ''), e.message.replace(/^\S+: /, '')); }
}

/** What to do with a record by the state of its original, with the defaults. */
export function checkTrack(value, path) {
  const track = {...TRACK, ...fields(value, path, ['key', ...Object.keys(ACTIONS)])};
  if (track.key !== undefined) template(track.key, `${path}/key`);
  for (const [state, actions] of Object.entries(ACTIONS)) if (!actions.includes(track[state])) fail(`${path}/${state}`, `expected ${actions.join(', ')}`);
  return track;
}

/** Limits of a session, all or some, as they are written. */
function checkRotate(value, path) {
  fields(value, path, [...Object.keys(ROTATE), 'renewFrom']);
  const {maxTokens, maxSize, maxAge, renewFrom} = {...ROTATE, ...value};
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) fail(`${path}/maxTokens`, 'expected a number above 0');
  if (parseSize(maxSize) === null) fail(`${path}/maxSize`, 'expected a size such as "50MB"');
  if (parseAge(maxAge) === null) fail(`${path}/maxAge`, 'expected an age such as "7d", "12h" or "30m"');
  if (renewFrom !== undefined && !(typeof renewFrom === 'number' && renewFrom > 0 && renewFrom < 1)) fail(`${path}/renewFrom`, 'expected a part of the limits between 0 and 1, such as 0.5');
  return value;
}
/** The limits for the sessions of an entry. */
export const rotateOf = ({apps, defaults}, app) => ({...defaults.rotate, ...(Object.hasOwn(apps, app) ? apps[app].rotate : {})});

/** What to try, in this order, for a session that moves to an entry. */
export const levelsOf = ({apps}, app) => LEVELS.slice(LEVELS.indexOf(apps[app]?.transfer ?? 'full'));

/** Returns the configuration with its defaults, or throws invalid_config with the path of the wrong field. */
export function validateRouterConfig(value) {
  const {apps = {}, defaults = {}, rules = []} = fields(value, '', ['apps', 'defaults', 'rules']);
  if (!isObject(apps)) fail('/apps', 'expected an object');
  for (const [name, entry] of Object.entries(apps)) {
    const path = `/apps/${name}`;
    if (!NAME.test(name)) fail(path, 'a name has letters, digits, - and _');
    fields(entry, path, ['node', 'lease', 'rotate', 'transfer']);
    text(entry.node, `${path}/node`);
    if (entry.rotate !== undefined) checkRotate(entry.rotate, `${path}/rotate`);
    if (entry.transfer !== undefined && !LEVELS.includes(entry.transfer)) fail(`${path}/transfer`, `expected ${LEVELS.join(', ')}`);
    // pappai itself checks the rules, keys and exec when the lease is made.
    fields(entry.lease ?? {}, `${path}/lease`, ['rpc', 'files', 'exec']);
    if (entry.lease?.rpc !== undefined && !Array.isArray(entry.lease.rpc)) fail(`${path}/lease/rpc`, 'expected a list of rules');
  }
  checkChat(defaults, '/defaults', apps, ['rotate']);
  const rotate = {...ROTATE, ...checkRotate(defaults.rotate ?? {}, '/defaults/rotate')};
  if (!Array.isArray(rules)) fail('/rules', 'expected a list');
  const ids = new Set();
  return {apps, defaults: {...defaults, rotate}, rules: rules.map((rule, i) => {
    const path = `/rules/${i}`;
    fields(rule, path, ['id', 'node', 'events', 'key', 'reason', 'track', 'batch', 'chat']);
    if (typeof rule.id !== 'string' || !NAME.test(rule.id)) fail(`${path}/id`, 'expected letters, digits, - and _');
    if (ids.has(rule.id)) fail(`${path}/id`, 'this ID is already used');
    ids.add(rule.id);
    if (typeof rule.node !== 'string' && !Array.isArray(rule.node)) fail(`${path}/node`, 'expected a node or a list of nodes');
    if (rule.events === undefined) fail(`${path}/events`, 'expected a name, a list or {NAME: SCHEMA}');
    template(rule.key, `${path}/key`);
    if (rule.reason !== undefined) text(rule.reason, `${path}/reason`);
    const track = checkTrack(rule.track ?? {}, `${path}/track`);
    if (rule.batch !== undefined) template(fields(rule.batch, `${path}/batch`, ['key']).key, `${path}/batch/key`);
    checkChat(rule.chat ?? {}, `${path}/chat`, apps);
    if ((rule.chat?.app ?? defaults.app) === undefined) fail(`${path}/chat/app`, 'name an entry of apps here or in defaults');
    return {...rule, track};
  })};
}
