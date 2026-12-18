import { createHash } from 'node:crypto';

/**
 * Canonical privacy-safe schema, allowlist sanitizers, and strict validators
 * for tokenheat machine shards and merged ledgers.
 *
 * Privacy contract:
 * - Only non-negative integer counters, YYYY-MM-DD dates, IANA/UTC timezone,
 *   salted 10-char machine IDs, and salted 8-char session hashes are allowed.
 * - Never stores file paths, prompts, chat titles, repo/project names,
 *   hostnames, usernames, API keys, or cost/invoice/billing fields.
 */

export const SCHEMA_VERSION = 1;
export const PARSER_VERSION = '0.1.0';

export const PROVIDERS = Object.freeze(['codex', 'claude', 'antigravity']);

export const PROVIDER_META = Object.freeze({
  codex: Object.freeze({ label: 'Codex', modelFamily: 'GPT' }),
  claude: Object.freeze({ label: 'Claude', modelFamily: 'Claude' }),
  antigravity: Object.freeze({ label: 'Antigravity', modelFamily: 'Gemini' }),
});

export const ALLOWED_SHARD_KEYS = Object.freeze(
  new Set([
    'schemaVersion',
    'parserVersion',
    'machineId',
    'sourceKind',
    'timezone',
    'updatedAt',
    'days',
  ]),
);

export const ALLOWED_PROVIDER_DAY_KEYS = Object.freeze(
  new Set([
    'inputUncached',
    'inputCached',
    'cacheWrite',
    'output',
    'thinking',
    'total',
    'calls',
    'sessions',
    'sessionHashes',
  ]),
);

export const ALLOWED_LEDGER_KEYS = Object.freeze(
  new Set([
    'schemaVersion',
    'updatedAt',
    'scopeNote',
    'window',
    'machines',
    'totals',
    'providers',
    'daily',
  ]),
);

const ALLOWED_WINDOW_KEYS = new Set(['start', 'end', 'weeks']);

const ALLOWED_TOTALS_KEYS = new Set([
  'totalTokens',
  'inputUncached',
  'inputCached',
  'cacheWrite',
  'outputTokens',
  'thinkingTokens',
  'cacheHitRatePct',
  'apiCalls',
  'sessions',
  'activeDays',
  'longestStreakDays',
  'currentStreakDays',
  'peakDay',
]);

const ALLOWED_TOTALS_PEAK_KEYS = new Set([
  'date',
  'total',
  'calls',
  'codex',
  'claude',
  'antigravity',
]);

const ALLOWED_PROVIDER_SUMMARY_KEYS = new Set([
  'label',
  'modelFamily',
  'totalTokens',
  'inputUncached',
  'inputCached',
  'cacheWrite',
  'outputTokens',
  'thinkingTokens',
  'cacheHitRatePct',
  'apiCalls',
  'sessions',
  'activeDays',
  'longestStreakDays',
  'currentStreakDays',
  'peakDay',
]);

const ALLOWED_PROVIDER_PEAK_KEYS = new Set(['date', 'total', 'calls']);

const ALLOWED_DAILY_KEYS = new Set([
  'date',
  'total',
  'codex',
  'claude',
  'antigravity',
  'calls',
  'output',
]);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MACHINE_ID_RE = /^m_[0-9a-f]{10}$/;
const SESSION_HASH_RE = /^[0-9a-f]{8}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const TIMEZONE_RE = /^[A-Za-z0-9_/+.-]{1,64}$/;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const FORBIDDEN_KEY_NAMES = new Set([
  'path',
  'filepath',
  'file',
  'files',
  'cwd',
  'dir',
  'directory',
  'home',
  'homedir',
  'hostname',
  'host',
  'username',
  'user',
  'prompt',
  'prompts',
  'message',
  'messages',
  'content',
  'title',
  'summary',
  'repo',
  'repository',
  'project',
  'workspace',
  'cost',
  'costusd',
  'est_api_cost_usd',
  'price',
  'usd',
  'invoice',
  'billing',
  'card',
  'email',
  'secret',
  'apikey',
  'api_key',
  'password',
  'authorization',
  'cookie',
  'ip',
  'mac',
]);

const PRIVACY_VALUE_RULES = [
  {
    name: 'filesystem-path',
    re: /(?:^|[\s"'=(])(?:\/Users\/|\/home\/|\/Volumes\/|\/private\/var\/|\/tmp\/|[A-Za-z]:\\Users\\|~\/)/i,
  },
  {
    name: 'email-address',
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  },
  {
    name: 'secret-token',
    re: /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
  },
  {
    name: 'bearer-token',
    re: /\bBearer\s+[A-Za-z0-9._-]{16,}/i,
  },
  {
    name: 'currency-amount',
    re: /(?:^|[\s(])\$\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s*USD\b/i,
  },
  {
    name: 'local-hostname',
    re: /\b[A-Za-z0-9-]+\.(?:local|ts\.net)\b/i,
  },
  {
    name: 'ipv4-address',
    re: /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/,
  },
];

/**
 * @typedef {'codex' | 'claude' | 'antigravity'} ProviderName
 *
 * @typedef {object} ProviderDay
 * @property {number} inputUncached
 * @property {number} inputCached
 * @property {number} cacheWrite
 * @property {number} output
 * @property {number} thinking
 * @property {number} total
 * @property {number} calls
 * @property {number} sessions
 * @property {string[]} sessionHashes
 *
 * @typedef {object} MachineShard
 * @property {1} schemaVersion
 * @property {string} parserVersion
 * @property {string} machineId
 * @property {'local'} sourceKind
 * @property {string} timezone
 * @property {string} updatedAt
 * @property {Record<string, Partial<Record<ProviderName, ProviderDay>>>} days
 *
 * @typedef {object} TotalsPeakDay
 * @property {string | null} date
 * @property {number} total
 * @property {number} calls
 * @property {number} codex
 * @property {number} claude
 * @property {number} antigravity
 *
 * @typedef {object} ProviderPeakDay
 * @property {string | null} date
 * @property {number} total
 * @property {number} calls
 *
 * @typedef {object} ProviderSummary
 * @property {string} label
 * @property {string} modelFamily
 * @property {number} totalTokens
 * @property {number} inputUncached
 * @property {number} inputCached
 * @property {number} cacheWrite
 * @property {number} outputTokens
 * @property {number} thinkingTokens
 * @property {number} cacheHitRatePct
 * @property {number} apiCalls
 * @property {number} sessions
 * @property {number} activeDays
 * @property {number} longestStreakDays
 * @property {number} currentStreakDays
 * @property {ProviderPeakDay} peakDay
 *
 * @typedef {object} DailyRow
 * @property {string} date
 * @property {number} total
 * @property {number} codex
 * @property {number} claude
 * @property {number} antigravity
 * @property {number} calls
 * @property {number} output
 *
 * @typedef {object} MergedLedger
 * @property {1} schemaVersion
 * @property {string} updatedAt
 * @property {string} scopeNote
 * @property {{ start: string, end: string, weeks: number }} window
 * @property {number} machines
 * @property {{
 *   totalTokens: number,
 *   inputUncached: number,
 *   inputCached: number,
 *   cacheWrite: number,
 *   outputTokens: number,
 *   thinkingTokens: number,
 *   cacheHitRatePct: number,
 *   apiCalls: number,
 *   sessions: number,
 *   activeDays: number,
 *   longestStreakDays: number,
 *   currentStreakDays: number,
 *   peakDay: TotalsPeakDay
 * }} totals
 * @property {Record<ProviderName, ProviderSummary>} providers
 * @property {DailyRow[]} daily
 */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function toNonNegativeInt(value) {
  if (typeof value === 'bigint') {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const truncated = Math.trunc(n);
  return Math.min(truncated, Number.MAX_SAFE_INTEGER);
}

/**
 * Validates that a string is a real Gregorian calendar YYYY-MM-DD date.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidDateString(value) {
  if (typeof value !== 'string') return false;
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Validates an ISO-8601 UTC/offset timestamp string.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidIsoTimestamp(value) {
  if (typeof value !== 'string' || !ISO_TIMESTAMP_RE.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

/**
 * Validates a canonical machineId (`m_<10 lowercase hex>`).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidMachineId(value) {
  return typeof value === 'string' && MACHINE_ID_RE.test(value);
}

/**
 * Validates a canonical 8-char lowercase hex session hash.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidSessionHash(value) {
  return typeof value === 'string' && SESSION_HASH_RE.test(value);
}

/**
 * Validates an IANA/UTC timezone identifier without path traversal characters.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidTimezone(value) {
  if (typeof value !== 'string' || !TIMEZONE_RE.test(value)) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('..')) return false;
  return true;
}

/**
 * Produces an irreversible, salted 8-char lowercase hex session hash.
 * @param {string} rawSessionId
 * @param {string} [salt='']
 * @returns {string}
 */
export function hashSessionId(rawSessionId, salt = '') {
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw new TypeError('rawSessionId must be a non-empty string');
  }
  return createHash('sha256')
    .update(`${String(salt)}\0${rawSessionId}`)
    .digest('hex')
    .slice(0, 8);
}

/**
 * Produces a privacy-safe machine identifier (`m_<10 lowercase hex>`) from a local seed.
 * Never embeds hostnames, usernames, or hardware UUIDs in plaintext.
 * @param {string} rawMachineSeed
 * @param {string} [salt='']
 * @returns {string}
 */
export function computeMachineId(rawMachineSeed, salt = '') {
  if (typeof rawMachineSeed !== 'string' || rawMachineSeed.length === 0) {
    throw new TypeError('rawMachineSeed must be a non-empty string');
  }
  const digest = createHash('sha256')
    .update(`${String(salt)}\0${rawMachineSeed}`)
    .digest('hex')
    .slice(0, 10);
  return `m_${digest}`;
}

/**
 * Creates a zeroed canonical ProviderDay object.
 * @returns {ProviderDay}
 */
export function createEmptyProviderDay() {
  return {
    inputUncached: 0,
    inputCached: 0,
    cacheWrite: 0,
    output: 0,
    thinking: 0,
    total: 0,
    calls: 0,
    sessions: 0,
    sessionHashes: [],
  };
}

/**
 * Projects any raw provider-day record onto the strict privacy allowlist.
 * Drops all non-allowlisted keys and any malformed session hash strings.
 *
 * Note on token accounting:
 * `thinking` is a breakdown subset of `output` across Codex, Claude, and Antigravity,
 * so the canonical component sum is `inputUncached + inputCached + cacheWrite + output`.
 *
 * @param {unknown} raw
 * @returns {ProviderDay}
 */
export function sanitizeProviderDay(raw) {
  if (!isPlainObject(raw)) {
    return createEmptyProviderDay();
  }

  const inputUncached = toNonNegativeInt(raw.inputUncached);
  const inputCached = toNonNegativeInt(raw.inputCached);
  const cacheWrite = toNonNegativeInt(raw.cacheWrite);
  const output = toNonNegativeInt(raw.output);
  const thinking = toNonNegativeInt(raw.thinking);
  const calls = toNonNegativeInt(raw.calls);

  const hashSet = new Set();
  if (Array.isArray(raw.sessionHashes)) {
    for (const item of raw.sessionHashes) {
      if (isValidSessionHash(item)) {
        hashSet.add(item);
      }
    }
  }
  const sessionHashes = Array.from(hashSet).sort();
  const sessions = Math.max(toNonNegativeInt(raw.sessions), sessionHashes.length);

  const componentTotal = inputUncached + inputCached + cacheWrite + output;
  const providedTotal = toNonNegativeInt(raw.total);
  const total = Math.max(providedTotal, componentTotal);

  return {
    inputUncached,
    inputCached,
    cacheWrite,
    output,
    thinking,
    total,
    calls,
    sessions,
    sessionHashes,
  };
}

function isNonEmptyProviderDay(day) {
  return (
    day.total > 0 ||
    day.calls > 0 ||
    day.sessions > 0 ||
    day.sessionHashes.length > 0
  );
}

/**
 * Projects a raw MachineShard onto the strict canonical privacy allowlist.
 * Strips unknown top-level keys, invalid dates, unknown providers, and
 * non-allowlisted provider fields. Sorts days chronologically.
 *
 * @param {unknown} raw
 * @returns {MachineShard}
 */
export function sanitizeMachineShard(raw) {
  if (!isPlainObject(raw)) {
    throw new TypeError('MachineShard must be a plain object');
  }
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`Unsupported schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (!isValidMachineId(raw.machineId)) {
    throw new Error(
      `Invalid machineId: expected m_<10 lowercase hex>, got ${JSON.stringify(raw.machineId)}`,
    );
  }
  if (raw.sourceKind !== undefined && raw.sourceKind !== 'local') {
    throw new Error(`Unsupported sourceKind: ${String(raw.sourceKind)}`);
  }

  const parserVersion =
    typeof raw.parserVersion === 'string' && SEMVER_RE.test(raw.parserVersion)
      ? raw.parserVersion
      : PARSER_VERSION;

  const timezone = isValidTimezone(raw.timezone) ? raw.timezone : 'UTC';
  const updatedAt = isValidIsoTimestamp(raw.updatedAt)
    ? new Date(raw.updatedAt).toISOString()
    : new Date().toISOString();

  /** @type {MachineShard['days']} */
  const days = {};
  if (isPlainObject(raw.days)) {
    const sortedDates = Object.keys(raw.days).sort();
    for (const date of sortedDates) {
      if (!isValidDateString(date)) continue;
      const rawDay = raw.days[date];
      if (!isPlainObject(rawDay)) continue;

      /** @type {Partial<Record<ProviderName, ProviderDay>>} */
      const cleanDay = {};
      let hasProvider = false;

      for (const provider of PROVIDERS) {
        if (rawDay[provider] === undefined) continue;
        const cleanProvider = sanitizeProviderDay(rawDay[provider]);
        if (isNonEmptyProviderDay(cleanProvider)) {
          cleanDay[provider] = cleanProvider;
          hasProvider = true;
        }
      }

      if (hasProvider) {
        days[date] = cleanDay;
      }
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    parserVersion,
    machineId: raw.machineId,
    sourceKind: 'local',
    timezone,
    updatedAt,
    days,
  };
}

/**
 * Recursively scans any value (shard, ledger, or arbitrary JSON payload) for
 * forbidden PII keys, paths, emails, secrets, hostnames, IPs, or currency values.
 *
 * @param {unknown} value
 * @returns {{ ok: boolean, violations: string[] }}
 */
export function auditPrivacy(value) {
  /** @type {string[]} */
  const violations = [];

  /**
   * @param {unknown} node
   * @param {string} path
   */
  function visit(node, path) {
    if (typeof node === 'string') {
      for (const rule of PRIVACY_VALUE_RULES) {
        if (rule.re.test(node)) {
          violations.push(`${path}: matches forbidden pattern (${rule.name})`);
        }
      }
      return;
    }

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        visit(node[i], `${path}[${i}]`);
      }
      return;
    }

    if (isPlainObject(node)) {
      for (const [key, child] of Object.entries(node)) {
        const lowerKey = key.toLowerCase();
        if (FORBIDDEN_KEY_NAMES.has(lowerKey)) {
          violations.push(`${path}.${key}: forbidden key name`);
        }
        visit(child, `${path}.${key}`);
      }
    }
  }

  visit(value, '$');
  return { ok: violations.length === 0, violations };
}

function checkAllowedKeys(obj, allowed, path, errors) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${path}.${key}: disallowed key`);
    }
  }
}

/**
 * Strictly validates a MachineShard against the canonical schema and privacy contract.
 * Rejects any extra/non-allowlisted keys, invalid types, malformed dates/hashes, or PII.
 *
 * @param {unknown} shard
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateMachineShard(shard) {
  /** @type {string[]} */
  const errors = [];

  if (!isPlainObject(shard)) {
    return { ok: false, errors: ['$: shard must be a plain object'] };
  }

  checkAllowedKeys(shard, ALLOWED_SHARD_KEYS, '$', errors);

  if (shard.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`$.schemaVersion: expected ${SCHEMA_VERSION}`);
  }
  if (typeof shard.parserVersion !== 'string' || !SEMVER_RE.test(shard.parserVersion)) {
    errors.push('$.parserVersion: expected semver string');
  }
  if (!isValidMachineId(shard.machineId)) {
    errors.push('$.machineId: expected m_<10 lowercase hex>');
  }
  if (shard.sourceKind !== 'local') {
    errors.push('$.sourceKind: expected "local"');
  }
  if (!isValidTimezone(shard.timezone)) {
    errors.push('$.timezone: expected valid IANA/UTC timezone string');
  }
  if (!isValidIsoTimestamp(shard.updatedAt)) {
    errors.push('$.updatedAt: expected ISO-8601 timestamp');
  }

  if (!isPlainObject(shard.days)) {
    errors.push('$.days: expected plain object');
  } else {
    const providerSet = new Set(PROVIDERS);
    for (const [date, dayObj] of Object.entries(shard.days)) {
      const dayPath = `$.days["${date}"]`;
      if (!isValidDateString(date)) {
        errors.push(`${dayPath}: invalid YYYY-MM-DD date`);
        continue;
      }
      if (!isPlainObject(dayObj)) {
        errors.push(`${dayPath}: expected plain object`);
        continue;
      }
      checkAllowedKeys(dayObj, providerSet, dayPath, errors);

      for (const [provider, pDay] of Object.entries(dayObj)) {
        if (!providerSet.has(provider)) continue;
        const pPath = `${dayPath}.${provider}`;
        if (!isPlainObject(pDay)) {
          errors.push(`${pPath}: expected plain object`);
          continue;
        }
        checkAllowedKeys(pDay, ALLOWED_PROVIDER_DAY_KEYS, pPath, errors);

        const intFields = [
          'inputUncached',
          'inputCached',
          'cacheWrite',
          'output',
          'thinking',
          'total',
          'calls',
          'sessions',
        ];
        for (const field of intFields) {
          if (!isNonNegativeInt(pDay[field])) {
            errors.push(`${pPath}.${field}: expected non-negative safe integer`);
          }
        }

        if (!Array.isArray(pDay.sessionHashes)) {
          errors.push(`${pPath}.sessionHashes: expected array`);
        } else {
          const seen = new Set();
          for (let i = 0; i < pDay.sessionHashes.length; i += 1) {
            const h = pDay.sessionHashes[i];
            if (!isValidSessionHash(h)) {
              errors.push(`${pPath}.sessionHashes[${i}]: expected 8-char lowercase hex`);
            } else if (seen.has(h)) {
              errors.push(`${pPath}.sessionHashes[${i}]: duplicate session hash`);
            } else {
              seen.add(h);
            }
          }
          if (isNonNegativeInt(pDay.sessions) && pDay.sessions < pDay.sessionHashes.length) {
            errors.push(`${pPath}.sessions: cannot be less than sessionHashes.length`);
          }
        }

        if (
          isNonNegativeInt(pDay.inputUncached) &&
          isNonNegativeInt(pDay.inputCached) &&
          isNonNegativeInt(pDay.cacheWrite) &&
          isNonNegativeInt(pDay.output) &&
          isNonNegativeInt(pDay.total)
        ) {
          const minTotal =
            pDay.inputUncached + pDay.inputCached + pDay.cacheWrite + pDay.output;
          if (pDay.total < minTotal) {
            errors.push(`${pPath}.total: cannot be less than input + cacheWrite + output`);
          }
        }
      }
    }
  }

  const privacy = auditPrivacy(shard);
  for (const violation of privacy.violations) {
    errors.push(`privacy: ${violation}`);
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Strictly validates a MergedLedger (`ai-usage.json`) against the canonical schema
 * and privacy contract.
 *
 * @param {unknown} ledger
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateMergedLedger(ledger) {
  /** @type {string[]} */
  const errors = [];

  if (!isPlainObject(ledger)) {
    return { ok: false, errors: ['$: ledger must be a plain object'] };
  }

  checkAllowedKeys(ledger, ALLOWED_LEDGER_KEYS, '$', errors);

  if (ledger.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`$.schemaVersion: expected ${SCHEMA_VERSION}`);
  }
  if (!isValidIsoTimestamp(ledger.updatedAt)) {
    errors.push('$.updatedAt: expected ISO-8601 timestamp');
  }
  if (typeof ledger.scopeNote !== 'string' || ledger.scopeNote.length === 0 || ledger.scopeNote.length > 200) {
    errors.push('$.scopeNote: expected concise non-empty string (<= 200 chars)');
  }
  if (!isNonNegativeInt(ledger.machines)) {
    errors.push('$.machines: expected non-negative safe integer');
  }

  // window
  if (!isPlainObject(ledger.window)) {
    errors.push('$.window: expected plain object');
  } else {
    checkAllowedKeys(ledger.window, ALLOWED_WINDOW_KEYS, '$.window', errors);
    if (!isValidDateString(ledger.window.start)) {
      errors.push('$.window.start: invalid YYYY-MM-DD date');
    }
    if (!isValidDateString(ledger.window.end)) {
      errors.push('$.window.end: invalid YYYY-MM-DD date');
    }
    if (!isNonNegativeInt(ledger.window.weeks) || ledger.window.weeks < 1) {
      errors.push('$.window.weeks: expected positive integer');
    }
  }

  // totals
  if (!isPlainObject(ledger.totals)) {
    errors.push('$.totals: expected plain object');
  } else {
    checkAllowedKeys(ledger.totals, ALLOWED_TOTALS_KEYS, '$.totals', errors);
    const totalIntFields = [
      'totalTokens',
      'inputUncached',
      'inputCached',
      'cacheWrite',
      'outputTokens',
      'thinkingTokens',
      'apiCalls',
      'sessions',
      'activeDays',
      'longestStreakDays',
      'currentStreakDays',
    ];
    for (const f of totalIntFields) {
      if (!isNonNegativeInt(ledger.totals[f])) {
        errors.push(`$.totals.${f}: expected non-negative safe integer`);
      }
    }
    if (
      typeof ledger.totals.cacheHitRatePct !== 'number' ||
      !Number.isFinite(ledger.totals.cacheHitRatePct) ||
      ledger.totals.cacheHitRatePct < 0 ||
      ledger.totals.cacheHitRatePct > 100
    ) {
      errors.push('$.totals.cacheHitRatePct: expected number in [0, 100]');
    }

    const peak = ledger.totals.peakDay;
    if (!isPlainObject(peak)) {
      errors.push('$.totals.peakDay: expected plain object');
    } else {
      checkAllowedKeys(peak, ALLOWED_TOTALS_PEAK_KEYS, '$.totals.peakDay', errors);
      if (peak.date !== null && !isValidDateString(peak.date)) {
        errors.push('$.totals.peakDay.date: expected YYYY-MM-DD or null');
      }
      for (const f of ['total', 'calls', 'codex', 'claude', 'antigravity']) {
        if (!isNonNegativeInt(peak[f])) {
          errors.push(`$.totals.peakDay.${f}: expected non-negative safe integer`);
        }
      }
    }
  }

  // providers
  if (!isPlainObject(ledger.providers)) {
    errors.push('$.providers: expected plain object');
  } else {
    const providerSet = new Set(PROVIDERS);
    checkAllowedKeys(ledger.providers, providerSet, '$.providers', errors);
    for (const provider of PROVIDERS) {
      const p = ledger.providers[provider];
      const pPath = `$.providers.${provider}`;
      if (!isPlainObject(p)) {
        errors.push(`${pPath}: expected plain object`);
        continue;
      }
      checkAllowedKeys(p, ALLOWED_PROVIDER_SUMMARY_KEYS, pPath, errors);
      if (typeof p.label !== 'string' || p.label.length === 0) {
        errors.push(`${pPath}.label: expected non-empty string`);
      }
      if (typeof p.modelFamily !== 'string' || p.modelFamily.length === 0) {
        errors.push(`${pPath}.modelFamily: expected non-empty string`);
      }
      for (const f of [
        'totalTokens',
        'inputUncached',
        'inputCached',
        'cacheWrite',
        'outputTokens',
        'thinkingTokens',
        'apiCalls',
        'sessions',
        'activeDays',
        'longestStreakDays',
        'currentStreakDays',
      ]) {
        if (!isNonNegativeInt(p[f])) {
          errors.push(`${pPath}.${f}: expected non-negative safe integer`);
        }
      }
      if (
        typeof p.cacheHitRatePct !== 'number' ||
        !Number.isFinite(p.cacheHitRatePct) ||
        p.cacheHitRatePct < 0 ||
        p.cacheHitRatePct > 100
      ) {
        errors.push(`${pPath}.cacheHitRatePct: expected number in [0, 100]`);
      }
      if (!isPlainObject(p.peakDay)) {
        errors.push(`${pPath}.peakDay: expected plain object`);
      } else {
        checkAllowedKeys(p.peakDay, ALLOWED_PROVIDER_PEAK_KEYS, `${pPath}.peakDay`, errors);
        if (p.peakDay.date !== null && !isValidDateString(p.peakDay.date)) {
          errors.push(`${pPath}.peakDay.date: expected YYYY-MM-DD or null`);
        }
        for (const f of ['total', 'calls']) {
          if (!isNonNegativeInt(p.peakDay[f])) {
            errors.push(`${pPath}.peakDay.${f}: expected non-negative safe integer`);
          }
        }
      }
    }
  }

  // daily
  if (!Array.isArray(ledger.daily)) {
    errors.push('$.daily: expected array');
  } else {
    let prevDate = '';
    for (let i = 0; i < ledger.daily.length; i += 1) {
      const row = ledger.daily[i];
      const rPath = `$.daily[${i}]`;
      if (!isPlainObject(row)) {
        errors.push(`${rPath}: expected plain object`);
        continue;
      }
      checkAllowedKeys(row, ALLOWED_DAILY_KEYS, rPath, errors);
      if (!isValidDateString(row.date)) {
        errors.push(`${rPath}.date: invalid YYYY-MM-DD date`);
      } else {
        if (prevDate && row.date <= prevDate) {
          errors.push(`${rPath}.date: must be strictly sorted chronologically`);
        }
        prevDate = row.date;
      }
      for (const f of ['total', 'codex', 'claude', 'antigravity', 'calls', 'output']) {
        if (!isNonNegativeInt(row[f])) {
          errors.push(`${rPath}.${f}: expected non-negative safe integer`);
        }
      }
    }
  }

  const privacy = auditPrivacy(ledger);
  for (const violation of privacy.violations) {
    errors.push(`privacy: ${violation}`);
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Sanitizes, validates, and deterministically serializes a MachineShard to JSON.
 * @param {unknown} rawShard
 * @returns {string}
 */
export function serializeShard(rawShard) {
  const clean = sanitizeMachineShard(rawShard);
  const check = validateMachineShard(clean);
  if (!check.ok) {
    throw new Error(`Invalid MachineShard:\n- ${check.errors.join('\n- ')}`);
  }
  return `${JSON.stringify(clean, null, 2)}\n`;
}

/**
 * Validates and deterministically serializes a MergedLedger to JSON.
 * @param {MergedLedger} ledger
 * @returns {string}
 */
export function serializeLedger(ledger) {
  const check = validateMergedLedger(ledger);
  if (!check.ok) {
    throw new Error(`Invalid MergedLedger:\n- ${check.errors.join('\n- ')}`);
  }
  return `${JSON.stringify(ledger, null, 2)}\n`;
}
