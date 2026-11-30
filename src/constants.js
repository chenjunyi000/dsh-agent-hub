/** Stable plugin identity. The route prefix and the client closure id both use it. */
export const PLUGIN_ID = 'dsh-agent-deck';
export const ROUTE_PREFIX = `/plugin/${PLUGIN_ID}`;

/** State lives in `$DSH_HOME/agent-hub/state.json`; nothing is written into the workspace. */
export const STATE_DIR = 'agent-hub';
export const STATE_FILE = 'state.json';

export const MAX_WORKERS = 24;
export const MAX_PROFILES = 20;
export const MAX_RUNS = 50;
export const MAX_PROMPT_CHARS = 20_000;
export const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
export const MAX_LEAD_GUIDANCE_CHARS = 8_000;
export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const MAX_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_PARALLEL = 8;
export const WORKER_MAX_ATTEMPTS = 3;
export const DETECT_TIMEOUT_MS = 3_000;
export const VERSION_CACHE_MS = 6 * 60 * 60 * 1000;
export const UPDATE_THROTTLE_MS = 10_000;
export const UPDATE_FETCH_TIMEOUT_MS = 8_000;

export const DEFAULT_AGENT = 'claude';
export const DEFAULT_MODEL = 'default';

/* ------------------------------------------------------------ architect */

/**
 * Lead turns in a row with no progress (no new task, worker or checkpoint)
 * before the external architect is paused. `architect.rs:64` MAX_STALLED_WAKES.
 */
export const ARCHITECT_MAX_STALLED_WAKES = 8;

/**
 * A lead turn with no CLI output for this long is stopped.
 * `architect/watchdog.rs:7` SILENCE_MINUTES = 20.
 */
export const ARCHITECT_SILENCE_MS = 20 * 60 * 1000;

/** Failed lead turns are retried this many times before the failure is reported. */
export const ARCHITECT_MAX_RETRIES = 1;
