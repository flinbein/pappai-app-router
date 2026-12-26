// When a session has grown enough to be replaced by a new one that starts from its summary.
import { parseSize } from '@flinbein/pappai-agent-kit/config';
import { parseAge } from './config.mjs';

// The provider compacts a history that fills the window; a summary written before that is better.
const WINDOW_SHARE = 0.8;

/** Why the session is due: "tokens", "size", "age" or null. */
export function due({usage, size = 0}, createdAt, rotate, now) {
  const tokens = Math.min(rotate.maxTokens, usage?.window ? usage.window * WINDOW_SHARE : Infinity);
  if (usage?.tokens >= tokens) return 'tokens';
  if (size >= parseSize(rotate.maxSize)) return 'size';
  return createdAt !== null && now - createdAt >= parseAge(rotate.maxAge) ? 'age' : null;
}
