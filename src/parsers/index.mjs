import { arch, homedir, hostname, platform } from 'node:os';
import {
  PARSER_VERSION,
  PROVIDERS,
  SCHEMA_VERSION,
  computeMachineId,
  isValidMachineId,
  sanitizeMachineShard,
  validateMachineShard,
} from '../schema.mjs';
import { parseAntigravity } from './antigravity.mjs';
import { parseClaude } from './claude.mjs';
import { parseCodex } from './codex.mjs';
import { resolveTimezone } from './common.mjs';

export { parseAntigravity, parseClaude, parseCodex };

/**
 * Resolves a deterministic, privacy-safe machine ID (`m_<10 lowercase hex>`).
 * Raw hostname/home path are hashed locally with `salt` and never stored.
 *
 * @param {{ machineId?: string, machineSeed?: string, salt?: string, homeDir?: string }} [options={}]
 * @returns {string}
 */
export function resolveMachineId(options = {}) {
  if (options.machineId && isValidMachineId(options.machineId)) {
    return options.machineId;
  }
  const seed =
    options.machineSeed ||
    `${hostname()}\0${platform()}\0${arch()}\0${options.homeDir || homedir()}`;
  return computeMachineId(seed, options.salt || '');
}

/**
 * Scans all local AI coding telemetry (Codex, Claude, Antigravity) read-only and
 * returns a privacy-clean, strictly validated `MachineShard`.
 *
 * Zero PII, file paths, prompts, repo names, hostnames, or costs ever leave disk:
 * every session identifier is reduced to an 8-char salted SHA-256 hash.
 *
 * @param {{
 *   salt?: string,
 *   timezone?: string,
 *   machineId?: string,
 *   machineSeed?: string,
 *   homeDir?: string,
 *   codexDir?: string,
 *   piDir?: string,
 *   includePi?: boolean,
 *   claudeProjectsDir?: string,
 *   coworkDirs?: string[],
 *   antigravityDirs?: string[],
 *   providers?: Array<'codex' | 'claude' | 'antigravity'>,
 *   updatedAt?: string,
 * }} [options={}]
 * @returns {Promise<import('../schema.mjs').MachineShard>}
 */
export async function scanAllLocal(options = {}) {
  const salt = String(options.salt ?? '');
  const timezone = resolveTimezone(options.timezone);
  const machineId = resolveMachineId({
    machineId: options.machineId,
    machineSeed: options.machineSeed,
    salt,
    homeDir: options.homeDir,
  });

  const enabled = new Set(
    Array.isArray(options.providers) && options.providers.length > 0
      ? options.providers
      : PROVIDERS,
  );

  const perProvider = {
    codex: enabled.has('codex')
      ? await parseCodex({
          homeDir: options.homeDir,
          codexDir: options.codexDir,
          piDir: options.piDir,
          includePi: options.includePi,
          salt,
          timezone,
        })
      : {},
    claude: enabled.has('claude')
      ? parseClaude({
          homeDir: options.homeDir,
          claudeProjectsDir: options.claudeProjectsDir,
          coworkDirs: options.coworkDirs,
          salt,
          timezone,
        })
      : {},
    antigravity: enabled.has('antigravity')
      ? parseAntigravity({
          homeDir: options.homeDir,
          antigravityDirs: options.antigravityDirs,
          salt,
          timezone,
        })
      : {},
  };

  /** @type {Set<string>} */
  const allDates = new Set();
  for (const provider of PROVIDERS) {
    for (const date of Object.keys(perProvider[provider])) {
      allDates.add(date);
    }
  }

  /** @type {import('../schema.mjs').MachineShard['days']} */
  const days = {};
  for (const date of Array.from(allDates).sort()) {
    /** @type {Partial<Record<import('../schema.mjs').ProviderName, import('../schema.mjs').ProviderDay>>} */
    const entry = {};
    for (const provider of PROVIDERS) {
      const pDay = perProvider[provider][date];
      if (pDay) entry[provider] = pDay;
    }
    if (Object.keys(entry).length > 0) {
      days[date] = entry;
    }
  }

  const shard = sanitizeMachineShard({
    schemaVersion: SCHEMA_VERSION,
    parserVersion: PARSER_VERSION,
    machineId,
    sourceKind: 'local',
    timezone,
    updatedAt: options.updatedAt || new Date().toISOString(),
    days,
  });

  const check = validateMachineShard(shard);
  if (!check.ok) {
    throw new Error(`scanAllLocal produced invalid MachineShard:\n- ${check.errors.join('\n- ')}`);
  }

  return shard;
}
