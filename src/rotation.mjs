// When a session has grown enough to be replaced by a new one that starts from its summary.
import { parseSize } from '@flinbein/pappai-agent-kit/config';
import { parseAge } from './config.mjs';

// The provider compacts a history that fills the window; a summary written before that is better.
const WINDOW_SHARE = 0.8;
// The second and last notice.
const LAST = 0.9;

/** @typedef {{reason: 'tokens' | 'size' | 'age', used: number, limit: number, part: number, show: [number | string, number | string]}} Measure
 *  part: 1 is the limit; show: both numbers for people */

/** How full a session is, by each limit. state: what agent.session.get says. @returns {Measure[]} */
export function measure({usage, size = 0}, createdAt, rotate, now) {
  const tokens = Math.floor(Math.min(rotate.maxTokens, usage?.window ? usage.window * WINDOW_SHARE : Infinity)), age = createdAt === null ? 0 : now - createdAt;
  const of = (reason, used, limit, show) => ({reason, used, limit, part: used / limit, show});
  return [of('tokens', usage?.tokens ?? 0, tokens, [usage?.tokens ?? 0, tokens]), of('size', size, parseSize(rotate.maxSize), [showSize(size), rotate.maxSize]), of('age', age, parseAge(rotate.maxAge), [showAge(age), rotate.maxAge])];
}
const showSize = bytes => {
  const [n, unit] = bytes >= 1e9 ? [bytes / 1e9, 'GB'] : [bytes / 1e6, 'MB'];
  return `${n < 10 ? Math.floor(n * 10) / 10 : Math.floor(n)}${unit}`;
};
const showAge = ms => { const m = Math.floor(ms / 60e3); return m >= 1440 ? `${Math.floor(m / 1440)}d` : m >= 60 ? `${Math.floor(m / 60)}h` : `${m}m`; };

/** The limit that comes first. */
export const fullest = measures => measures.reduce((a, b) => b.part > a.part ? b : a);
/** {tokens, limit}, {size, limit} or {age, limit}. */
export const shown = ({reason, show: [used, limit]}) => ({[reason]: used, limit});
/** How many notices the session deserves: 0, 1 or 2. */
export const noticesDue = ({part}, {renewFrom}) => renewFrom === undefined || part < renewFrom ? 0 : part < LAST ? 1 : 2;

/** Why the session is due: "tokens", "size", "age" or null. */
export const due = (state, createdAt, rotate, now) => measure(state, createdAt, rotate, now).find(m => m.part >= 1)?.reason ?? null;
