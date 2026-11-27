import os from 'node:os';
import path from 'node:path';
import { childEnvValue } from './child-env.js';

// Concurrent first opens of Kilo 7.8.32 can attempt the same SQLite migration.
// A confirmed session means migration is over, so release all waiting callers
// before the first model prompt. If an opener fails, let just the next one try.
const openings = new Map();

export function reserveKiloStartup(env, platform = process.platform) {
  const home = childEnvValue(env, 'HOME', platform) || childEnvValue(env, 'USERPROFILE', platform) || os.homedir();
  const root = path.resolve(childEnvValue(env, 'XDG_DATA_HOME', platform) || path.join(home, '.local', 'share'));
  const key = platform === 'win32' ? root.toLowerCase() : root;
  let state = openings.get(key);
  if (!state) {
    state = { ready: Promise.withResolvers(), tail: Promise.resolve(), count: 0 };
    openings.set(key, state);
  }
  const slot = Promise.withResolvers();
  const previous = state.tail;
  state.tail = previous.then(() => slot.promise);
  state.count++;
  let finished = false;
  return {
    wait: Promise.race([previous, state.ready.promise]),
    finish(ready = false) {
      if (finished) return;
      finished = true;
      if (ready) state.ready.resolve();
      slot.resolve();
      if (--state.count === 0) openings.delete(key);
    },
  };
}
