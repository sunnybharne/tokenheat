import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  createEmptyProviderDay,
  hashSessionId,
  isValidTimezone,
  sanitizeProviderDay,
} from '../schema.mjs';

/**
 * Resolves a validated IANA/UTC timezone string, defaulting to the host's local timezone.
 * @param {string | undefined} timezone
 * @returns {string}
 */
export function resolveTimezone(timezone) {
  if (timezone && isValidTimezone(timezone)) {
    try {
      // Verify the runtime ICU database recognizes this timezone.
      new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(0);
      return timezone;
    } catch {
      // Fall through to host default / UTC.
    }
  }
  try {
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (local && isValidTimezone(local)) return local;
  } catch {
    // Ignore Intl errors.
  }
  return 'UTC';
}

/**
 * Creates a fast YYYY-MM-DD formatter in the given IANA/UTC timezone.
 * @param {string} timezone
 * @returns {(ms: number) => string | null}
 */
export function createDayFormatter(timezone) {
  const tz = resolveTimezone(timezone);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  return (ms) => {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
    try {
      const s = fmt.format(ms);
      // Guard against non-ISO locale quirk on unusual runtimes.
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
      const parts = fmt.formatToParts(ms);
      const y = parts.find((p) => p.type === 'year')?.value;
      const m = parts.find((p) => p.type === 'month')?.value;
      const d = parts.find((p) => p.type === 'day')?.value;
      if (y && m && d) return `${y.padStart(4, '0')}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
      return null;
    } catch {
      return null;
    }
  };
}

/**
 * Parses an ISO-8601 / RFC3339 timestamp string (including nanosecond precision) to Unix ms.
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseIsoMs(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value.startsWith('0001-01-01')) return null;
  const direct = Date.parse(value);
  if (Number.isFinite(direct)) return direct;
  // Fallback for space-separated or >3 fractional digit RFC3339 strings
  const normalized = value.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Converts a numeric field into a safe non-negative integer.
 * @param {unknown} value
 * @returns {number}
 */
export function toInt(value) {
  if (typeof value === 'bigint') {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.trunc(n), Number.MAX_SAFE_INTEGER);
}

/**
 * Safe file mtime in Unix milliseconds, or null if inaccessible.
 * @param {string} filePath
 * @returns {number | null}
 */
export function safeMtimeMs(filePath) {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Recursively collects file paths under `rootDir` matching `predicate(name, fullPath)`.
 * Returns paths sorted lexicographically for deterministic execution.
 * Silently ignores missing or unreadable directories.
 *
 * @param {string} rootDir
 * @param {(name: string, fullPath: string) => boolean} predicate
 * @returns {string[]}
 */
export function walkFiles(rootDir, predicate) {
  /** @type {string[]} */
  const results = [];
  if (!rootDir) return results;

  /** @param {string} dir */
  function visit(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
      } else if (entry.isFile()) {
        if (predicate(entry.name, fullPath)) {
          results.push(fullPath);
        }
      }
    }
  }

  visit(rootDir);
  results.sort();
  return results;
}

/**
 * Accumulator for per-day ProviderDay metrics with salted session hash tracking.
 */
export class DailyBucketAccumulator {
  /**
   * @param {string} salt
   */
  constructor(salt = '') {
    this.salt = String(salt ?? '');
    /** @type {Map<string, ReturnType<typeof createEmptyProviderDay> & { _hashes: Set<string> }>} */
    this.buckets = new Map();
    /** @type {Map<string, string>} */
    this.hashCache = new Map();
  }

  /**
   * @param {string} rawId
   * @returns {string}
   */
  hashId(rawId) {
    let h = this.hashCache.get(rawId);
    if (h === undefined) {
      h = hashSessionId(rawId, this.salt);
      this.hashCache.set(rawId, h);
    }
    return h;
  }

  /**
   * @param {string} dayKey
   */
  ensureDay(dayKey) {
    let b = this.buckets.get(dayKey);
    if (!b) {
      b = { ...createEmptyProviderDay(), _hashes: new Set() };
      this.buckets.set(dayKey, b);
    }
    return b;
  }

  /**
   * Adds token metrics and optional call/session attribution to a YYYY-MM-DD bucket.
   *
   * @param {string} dayKey
   * @param {{
   *   inputUncached?: number,
   *   inputCached?: number,
   *   cacheWrite?: number,
   *   output?: number,
   *   thinking?: number,
   *   total?: number,
   *   calls?: number,
   *   sessionId?: string | null,
   * }} delta
   */
  add(dayKey, delta) {
    if (!dayKey) return;
    const b = this.ensureDay(dayKey);
    const inputUncached = toInt(delta.inputUncached);
    const inputCached = toInt(delta.inputCached);
    const cacheWrite = toInt(delta.cacheWrite);
    const output = toInt(delta.output);
    const thinking = toInt(delta.thinking);
    const componentTotal = inputUncached + inputCached + cacheWrite + output;
    const total = Math.max(toInt(delta.total), componentTotal);
    const calls = toInt(delta.calls);

    b.inputUncached += inputUncached;
    b.inputCached += inputCached;
    b.cacheWrite += cacheWrite;
    b.output += output;
    b.thinking += thinking;
    b.total += total;
    b.calls += calls;

    if (delta.sessionId) {
      b._hashes.add(this.hashId(delta.sessionId));
    }
  }

  /**
   * Records session presence on a day without adding tokens (e.g., span endpoints).
   * @param {string} dayKey
   * @param {string} sessionId
   */
  addSessionOnly(dayKey, sessionId) {
    if (!dayKey || !sessionId) return;
    const b = this.ensureDay(dayKey);
    b._hashes.add(this.hashId(sessionId));
  }

  /**
   * Converts accumulated buckets into a chronologically sorted `Record<string, ProviderDay>`
   * projected strictly onto the privacy allowlist.
   *
   * @returns {Record<string, import('../schema.mjs').ProviderDay>}
   */
  toProviderDays() {
    /** @type {Record<string, import('../schema.mjs').ProviderDay>} */
    const out = {};
    const dates = Array.from(this.buckets.keys()).sort();
    for (const date of dates) {
      const b = this.buckets.get(date);
      if (!b) continue;
      if (b.total <= 0 && b.calls <= 0) continue;
      const sessionHashes = Array.from(b._hashes).sort();
      out[date] = sanitizeProviderDay({
        inputUncached: b.inputUncached,
        inputCached: b.inputCached,
        cacheWrite: b.cacheWrite,
        output: b.output,
        thinking: b.thinking,
        total: b.total,
        calls: b.calls,
        sessions: sessionHashes.length,
        sessionHashes,
      });
    }
    return out;
  }
}
