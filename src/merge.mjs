import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PARSER_VERSION,
  PROVIDER_META,
  PROVIDERS,
  SCHEMA_VERSION,
  createEmptyProviderDay,
  isValidDateString,
  isValidIsoTimestamp,
  sanitizeMachineShard,
  validateMachineShard,
  validateMergedLedger,
} from './schema.mjs';

const MS_PER_DAY = 86_400_000;
const COUNTER_FIELDS = [
  'inputUncached',
  'inputCached',
  'cacheWrite',
  'output',
  'thinking',
  'total',
  'calls',
];

/**
 * Converts a valid YYYY-MM-DD date string to an exact UTC epoch day integer.
 * Immune to local timezone and DST transitions.
 * @param {string} isoDate
 * @returns {number}
 */
export function isoDateToDayNumber(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / MS_PER_DAY);
}

/**
 * Converts a UTC epoch day integer back to YYYY-MM-DD.
 * @param {number} dayNumber
 * @returns {string}
 */
export function dayNumberToIsoDate(dayNumber) {
  return new Date(dayNumber * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * Rounds cache hit rate percentage to 2 decimal places in [0, 100].
 * Formula: inputCached / (inputUncached + inputCached + cacheWrite) * 100
 *
 * @param {number} inputCached
 * @param {number} inputUncached
 * @param {number} [cacheWrite=0]
 * @returns {number}
 */
export function computeCacheHitRatePct(inputCached, inputUncached, cacheWrite = 0) {
  const denom = inputCached + inputUncached + cacheWrite;
  if (denom <= 0) return 0;
  return Math.round((inputCached / denom) * 10_000) / 100;
}

/**
 * Computes active day count, longest consecutive calendar-day streak, and
 * current streak (counting through `asOfDate` or `asOfDate - 1`).
 *
 * @param {Iterable<string>} activeDates
 * @param {string | null} [asOfDate=null]
 * @returns {{
 *   activeDays: number,
 *   longestStreakDays: number,
 *   currentStreakDays: number,
 *   longestStreakSpan: [string, string] | null
 * }}
 */
export function computeStreaks(activeDates, asOfDate = null) {
  const uniqueDates = Array.from(
    new Set(Array.from(activeDates).filter((d) => isValidDateString(d))),
  ).sort();

  if (uniqueDates.length === 0) {
    return {
      activeDays: 0,
      longestStreakDays: 0,
      currentStreakDays: 0,
      longestStreakSpan: null,
    };
  }

  const dayNums = uniqueDates.map(isoDateToDayNumber);
  const dayNumSet = new Set(dayNums);

  let longestStreakDays = 1;
  let longestStartIdx = 0;
  let longestEndIdx = 0;

  let runLength = 1;
  let runStartIdx = 0;

  for (let i = 1; i < dayNums.length; i += 1) {
    if (dayNums[i] === dayNums[i - 1] + 1) {
      runLength += 1;
    } else {
      runLength = 1;
      runStartIdx = i;
    }

    if (
      runLength > longestStreakDays ||
      (runLength === longestStreakDays && i > longestEndIdx)
    ) {
      longestStreakDays = runLength;
      longestStartIdx = runStartIdx;
      longestEndIdx = i;
    }
  }

  const latestActiveNum = dayNums[dayNums.length - 1];
  const refDayNum =
    asOfDate && isValidDateString(asOfDate)
      ? isoDateToDayNumber(asOfDate)
      : latestActiveNum;

  let currentStreakDays = 0;
  let anchor = null;
  if (dayNumSet.has(refDayNum)) {
    anchor = refDayNum;
  } else if (dayNumSet.has(refDayNum - 1)) {
    anchor = refDayNum - 1;
  }

  if (anchor !== null) {
    let cursor = anchor;
    while (dayNumSet.has(cursor)) {
      currentStreakDays += 1;
      cursor -= 1;
    }
  }

  return {
    activeDays: uniqueDates.length,
    longestStreakDays,
    currentStreakDays,
    longestStreakSpan: [uniqueDates[longestStartIdx], uniqueDates[longestEndIdx]],
  };
}

/**
 * Merges two ProviderDay snapshots for the SAME machine monotonically so purged
 * historical sessions (e.g. Claude Code's 30-day cleanup) never decrease or erase
 * previously recorded usage.
 *
 * @param {import('./schema.mjs').ProviderDay} existing
 * @param {import('./schema.mjs').ProviderDay} fresh
 * @returns {import('./schema.mjs').ProviderDay}
 */
function mergeProviderDayMonotonic(existing, fresh) {
  const existingSet = new Set(existing.sessionHashes);
  const freshSet = new Set(fresh.sessionHashes);

  const missingInFresh = existing.sessionHashes.filter((h) => !freshSet.has(h));
  const addedInFresh = fresh.sessionHashes.filter((h) => !existingSet.has(h));
  const unionHashes = Array.from(new Set([...existing.sessionHashes, ...fresh.sessionHashes])).sort();

  // Case 1: Fresh is purely a post-purge degraded subset of existing — keep existing intact.
  if (missingInFresh.length > 0 && addedInFresh.length === 0 && fresh.total <= existing.total) {
    return {
      ...existing,
      sessions: Math.max(existing.sessions, unionHashes.length),
      sessionHashes: unionHashes,
    };
  }

  // Case 2: Normal active-day growth where every existing session is still present and totals grew.
  if (
    missingInFresh.length === 0 &&
    fresh.total >= existing.total &&
    fresh.calls >= existing.calls &&
    fresh.output >= existing.output &&
    fresh.inputUncached >= existing.inputUncached &&
    fresh.inputCached >= existing.inputCached &&
    fresh.cacheWrite >= existing.cacheWrite &&
    fresh.thinking >= existing.thinking
  ) {
    return {
      ...fresh,
      sessions: Math.max(existing.sessions, fresh.sessions, unionHashes.length),
      sessionHashes: unionHashes,
    };
  }

  // Case 3: Mixed or partial purge/drift — monotonic elementwise high-water mark.
  const inputUncached = Math.max(existing.inputUncached, fresh.inputUncached);
  const inputCached = Math.max(existing.inputCached, fresh.inputCached);
  const cacheWrite = Math.max(existing.cacheWrite, fresh.cacheWrite);
  const output = Math.max(existing.output, fresh.output);
  const thinking = Math.max(existing.thinking, fresh.thinking);
  const calls = Math.max(existing.calls, fresh.calls);
  const total = Math.max(
    existing.total,
    fresh.total,
    inputUncached + inputCached + cacheWrite + output,
  );
  const sessions = Math.max(existing.sessions, fresh.sessions, unionHashes.length);

  return {
    inputUncached,
    inputCached,
    cacheWrite,
    output,
    thinking,
    total,
    calls,
    sessions,
    sessionHashes: unionHashes,
  };
}

/**
 * Monotonic historical guard for a single machine's shard.
 * Preserves any days or sessions purged from local disk (such as Claude's 30-day cleanup)
 * while accepting newer growth from `freshShard`.
 *
 * @param {import('./schema.mjs').MachineShard | null | undefined} existingShard
 * @param {import('./schema.mjs').MachineShard | null | undefined} freshShard
 * @returns {import('./schema.mjs').MachineShard}
 */
export function mergeMonotonic(existingShard, freshShard) {
  if (!existingShard && !freshShard) {
    throw new TypeError('mergeMonotonic requires at least one shard');
  }
  if (!existingShard) {
    return sanitizeMachineShard(freshShard);
  }
  if (!freshShard) {
    return sanitizeMachineShard(existingShard);
  }

  const existing = sanitizeMachineShard(existingShard);
  const fresh = sanitizeMachineShard(freshShard);

  if (existing.machineId !== fresh.machineId) {
    throw new Error(
      `mergeMonotonic requires matching machineId (${existing.machineId} !== ${fresh.machineId}); use mergeShards for multi-machine merges`,
    );
  }

  const allDates = Array.from(
    new Set([...Object.keys(existing.days), ...Object.keys(fresh.days)]),
  ).sort();

  /** @type {import('./schema.mjs').MachineShard['days']} */
  const mergedDays = {};

  for (const date of allDates) {
    const existingDay = existing.days[date] ?? {};
    const freshDay = fresh.days[date] ?? {};
    /** @type {Partial<Record<import('./schema.mjs').ProviderName, import('./schema.mjs').ProviderDay>>} */
    const mergedDay = {};

    for (const provider of PROVIDERS) {
      const e = existingDay[provider];
      const f = freshDay[provider];
      if (e && !f) {
        mergedDay[provider] = { ...e, sessionHashes: [...e.sessionHashes] };
      } else if (!e && f) {
        mergedDay[provider] = { ...f, sessionHashes: [...f.sessionHashes] };
      } else if (e && f) {
        mergedDay[provider] = mergeProviderDayMonotonic(e, f);
      }
    }

    if (Object.keys(mergedDay).length > 0) {
      mergedDays[date] = mergedDay;
    }
  }

  const updatedAt =
    Date.parse(fresh.updatedAt) >= Date.parse(existing.updatedAt)
      ? fresh.updatedAt
      : existing.updatedAt;

  return {
    schemaVersion: SCHEMA_VERSION,
    parserVersion: fresh.parserVersion || existing.parserVersion || PARSER_VERSION,
    machineId: fresh.machineId,
    sourceKind: 'local',
    timezone: fresh.timezone || existing.timezone || 'UTC',
    updatedAt,
    days: mergedDays,
  };
}

/**
 * Merges ProviderDay contributions from distinct machines for the same (date, provider),
 * deduplicating any overlapping `sessionHashes` (e.g. synced session directories across Macs).
 *
 * Strategy:
 * - Sort contributing entries largest-first (more hashes, then higher total) for determinism.
 * - Disjoint hashes (0% overlap): sum counters directly.
 * - Complete overlap (100% of entry's hashes already seen): take high-water max (no double count).
 * - Partial overlap (0 < novel < total): add only the novel session proportion (`novel / total`),
 *   keeping token totals internally consistent.
 *
 * @param {Array<{ machineId: string, updatedAt: string, data: import('./schema.mjs').ProviderDay }>} entries
 * @returns {import('./schema.mjs').ProviderDay}
 */
function mergeCrossMachineProviderDay(entries) {
  if (entries.length === 0) return createEmptyProviderDay();
  if (entries.length === 1) {
    const only = entries[0].data;
    return { ...only, sessionHashes: [...only.sessionHashes] };
  }

  const sorted = [...entries].sort((a, b) => {
    if (b.data.sessionHashes.length !== a.data.sessionHashes.length) {
      return b.data.sessionHashes.length - a.data.sessionHashes.length;
    }
    if (b.data.total !== a.data.total) return b.data.total - a.data.total;
    const dt = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    if (dt !== 0) return dt;
    return a.machineId.localeCompare(b.machineId);
  });

  const acc = {
    ...sorted[0].data,
    sessionHashes: [...sorted[0].data.sessionHashes],
  };
  const seenHashes = new Set(acc.sessionHashes);

  for (let i = 1; i < sorted.length; i += 1) {
    const entry = sorted[i].data;
    const totalHashes = entry.sessionHashes.length;

    if (totalHashes === 0) {
      for (const field of COUNTER_FIELDS) {
        acc[field] += entry[field];
      }
      acc.sessions += entry.sessions;
      continue;
    }

    const novelHashes = entry.sessionHashes.filter((h) => !seenHashes.has(h));

    if (novelHashes.length === totalHashes) {
      // Completely disjoint sessions across machines — full additive merge.
      for (const field of COUNTER_FIELDS) {
        acc[field] += entry[field];
      }
      for (const h of novelHashes) seenHashes.add(h);
      acc.sessions = Math.max(acc.sessions + entry.sessions, seenHashes.size);
    } else if (novelHashes.length === 0) {
      // 100% overlapping sessions — take high-water mark without double counting.
      acc.inputUncached = Math.max(acc.inputUncached, entry.inputUncached);
      acc.inputCached = Math.max(acc.inputCached, entry.inputCached);
      acc.cacheWrite = Math.max(acc.cacheWrite, entry.cacheWrite);
      acc.output = Math.max(acc.output, entry.output);
      acc.thinking = Math.max(acc.thinking, entry.thinking);
      acc.calls = Math.max(acc.calls, entry.calls);
      acc.total = Math.max(
        acc.total,
        entry.total,
        acc.inputUncached + acc.inputCached + acc.cacheWrite + acc.output,
      );
      acc.sessions = Math.max(acc.sessions, entry.sessions, seenHashes.size);
    } else {
      // Partial overlap — contribute only the novel session share proportionally.
      const ratio = novelHashes.length / totalHashes;
      const addInputUncached = Math.round(entry.inputUncached * ratio);
      const addInputCached = Math.round(entry.inputCached * ratio);
      const addCacheWrite = Math.round(entry.cacheWrite * ratio);
      const addOutput = Math.round(entry.output * ratio);
      const addThinking = Math.min(Math.round(entry.thinking * ratio), addOutput);
      const addCalls = Math.round(entry.calls * ratio);
      const addTotal = Math.max(
        Math.round(entry.total * ratio),
        addInputUncached + addInputCached + addCacheWrite + addOutput,
      );

      acc.inputUncached += addInputUncached;
      acc.inputCached += addInputCached;
      acc.cacheWrite += addCacheWrite;
      acc.output += addOutput;
      acc.thinking += addThinking;
      acc.calls += addCalls;
      acc.total += addTotal;

      for (const h of novelHashes) seenHashes.add(h);
      acc.sessions = Math.max(acc.sessions + novelHashes.length, seenHashes.size);
    }
  }

  acc.sessionHashes = Array.from(seenHashes).sort();
  acc.total = Math.max(
    acc.total,
    acc.inputUncached + acc.inputCached + acc.cacheWrite + acc.output,
  );
  return acc;
}

/**
 * Computes Sunday-aligned calendar window `{ start, end, weeks }` suitable for
 * GitHub-style 7-row contribution heatmaps.
 *
 * @param {string[]} sortedDates
 * @param {string} fallbackEndDate
 * @param {number | undefined} requestedWeeks
 * @returns {{ start: string, end: string, weeks: number }}
 */
function computeWindow(sortedDates, fallbackEndDate, requestedWeeks) {
  const endDate =
    sortedDates.length > 0 && sortedDates[sortedDates.length - 1] > fallbackEndDate
      ? sortedDates[sortedDates.length - 1]
      : fallbackEndDate;

  const endDayNum = isoDateToDayNumber(endDate);
  const endDow = new Date(endDayNum * MS_PER_DAY).getUTCDay(); // 0=Sun..6=Sat
  const endSundayNum = endDayNum - endDow;

  let weeks;
  if (Number.isSafeInteger(requestedWeeks) && requestedWeeks >= 1) {
    weeks = requestedWeeks;
  } else if (sortedDates.length === 0) {
    weeks = 26;
  } else {
    const firstDayNum = isoDateToDayNumber(sortedDates[0]);
    const firstDow = new Date(firstDayNum * MS_PER_DAY).getUTCDay();
    const firstSundayNum = firstDayNum - firstDow;
    const spanWeeks = Math.floor((endSundayNum - firstSundayNum) / 7) + 1;
    weeks = Math.max(26, spanWeeks);
  }

  const startSundayNum = endSundayNum - (weeks - 1) * 7;
  return {
    start: dayNumberToIsoDate(startSundayNum),
    end: endDate,
    weeks,
  };
}

/**
 * Merges one or more privacy-safe MachineShards into the canonical MergedLedger
 * (`ai-usage.json`), collapsing duplicate machineIds monotonically, deduplicating
 * overlapping sessionHashes across machines, and computing streaks, peak days,
 * cache hit rates, and per-provider summaries.
 *
 * @param {Array<import('./schema.mjs').MachineShard>} shards
 * @param {{
 *   scopeNote?: string,
 *   updatedAt?: string,
 *   asOfDate?: string,
 *   weeks?: number
 * }} [options={}]
 * @returns {import('./schema.mjs').MergedLedger}
 */
export function mergeShards(shards, options = {}) {
  if (!Array.isArray(shards)) {
    throw new TypeError('mergeShards expects an array of MachineShard objects');
  }

  // Step 1: Sanitize and collapse shards with the same machineId monotonically.
  /** @type {Map<string, import('./schema.mjs').MachineShard>} */
  const byMachine = new Map();
  for (const rawShard of shards) {
    const clean = sanitizeMachineShard(rawShard);
    const prev = byMachine.get(clean.machineId);
    byMachine.set(clean.machineId, prev ? mergeMonotonic(prev, clean) : clean);
  }

  const uniqueShards = Array.from(byMachine.values());
  const machineCount = uniqueShards.length;

  // Step 2: Determine canonical updatedAt & reference date for current streak.
  let latestUpdatedMs = 0;
  for (const shard of uniqueShards) {
    const ms = Date.parse(shard.updatedAt);
    if (ms > latestUpdatedMs) latestUpdatedMs = ms;
  }

  const updatedAt =
    options.updatedAt && isValidIsoTimestamp(options.updatedAt)
      ? new Date(options.updatedAt).toISOString()
      : latestUpdatedMs > 0
        ? new Date(latestUpdatedMs).toISOString()
        : new Date().toISOString();

  // Step 3: Collect per-(date, provider) entries across distinct machines.
  /** @type {Set<string>} */
  const allDatesSet = new Set();
  for (const shard of uniqueShards) {
    for (const date of Object.keys(shard.days)) {
      allDatesSet.add(date);
    }
  }
  const sortedDates = Array.from(allDatesSet).sort();

  const updatedUtcDate = updatedAt.slice(0, 10);
  const latestActiveDate = sortedDates.length > 0 ? sortedDates[sortedDates.length - 1] : null;
  const effectiveAsOfDate =
    options.asOfDate && isValidDateString(options.asOfDate)
      ? options.asOfDate
      : latestActiveDate && latestActiveDate > updatedUtcDate
        ? latestActiveDate
        : updatedUtcDate;

  // Step 4: Merge each (date, provider) across machines and aggregate totals.
  const providerAcc = {};
  for (const provider of PROVIDERS) {
    providerAcc[provider] = {
      totalTokens: 0,
      inputUncached: 0,
      inputCached: 0,
      cacheWrite: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      apiCalls: 0,
      sessions: 0,
      activeDates: [],
      seenHashes: new Set(),
      unhashedSessions: 0,
      peakDay: { date: null, total: 0, calls: 0 },
    };
  }

  let totalTokens = 0;
  let totalInputUncached = 0;
  let totalInputCached = 0;
  let totalCacheWrite = 0;
  let totalOutputTokens = 0;
  let totalThinkingTokens = 0;
  let totalApiCalls = 0;

  /** @type {string[]} */
  const overallActiveDates = [];
  /** @type {import('./schema.mjs').DailyRow[]} */
  const daily = [];
  /** @type {import('./schema.mjs').TotalsPeakDay} */
  let overallPeak = {
    date: null,
    total: 0,
    calls: 0,
    codex: 0,
    claude: 0,
    antigravity: 0,
  };

  for (const date of sortedDates) {
    const perProviderTotals = { codex: 0, claude: 0, antigravity: 0 };
    let dayTotal = 0;
    let dayCalls = 0;
    let dayOutput = 0;

    for (const provider of PROVIDERS) {
      const contributions = [];
      for (const shard of uniqueShards) {
        const dayData = shard.days[date]?.[provider];
        if (dayData) {
          contributions.push({
            machineId: shard.machineId,
            updatedAt: shard.updatedAt,
            data: dayData,
          });
        }
      }
      if (contributions.length === 0) continue;

      const merged = mergeCrossMachineProviderDay(contributions);
      if (merged.total <= 0 && merged.calls <= 0) continue;

      const pAcc = providerAcc[provider];
      pAcc.totalTokens += merged.total;
      pAcc.inputUncached += merged.inputUncached;
      pAcc.inputCached += merged.inputCached;
      pAcc.cacheWrite += merged.cacheWrite;
      pAcc.outputTokens += merged.output;
      pAcc.thinkingTokens += merged.thinking;
      pAcc.apiCalls += merged.calls;

      if (merged.sessionHashes.length > 0) {
        for (const h of merged.sessionHashes) pAcc.seenHashes.add(h);
        if (merged.sessions > merged.sessionHashes.length) {
          pAcc.unhashedSessions += merged.sessions - merged.sessionHashes.length;
        }
      } else {
        pAcc.unhashedSessions += merged.sessions;
      }

      if (merged.total > 0) {
        pAcc.activeDates.push(date);
        if (
          merged.total > pAcc.peakDay.total ||
          (merged.total === pAcc.peakDay.total && merged.calls > pAcc.peakDay.calls) ||
          (merged.total === pAcc.peakDay.total &&
            merged.calls === pAcc.peakDay.calls &&
            (pAcc.peakDay.date === null || date > pAcc.peakDay.date))
        ) {
          pAcc.peakDay = { date, total: merged.total, calls: merged.calls };
        }
      }

      perProviderTotals[provider] = merged.total;
      dayTotal += merged.total;
      dayCalls += merged.calls;
      dayOutput += merged.output;

      totalTokens += merged.total;
      totalInputUncached += merged.inputUncached;
      totalInputCached += merged.inputCached;
      totalCacheWrite += merged.cacheWrite;
      totalOutputTokens += merged.output;
      totalThinkingTokens += merged.thinking;
      totalApiCalls += merged.calls;
    }

    if (dayTotal > 0 || dayCalls > 0) {
      daily.push({
        date,
        total: dayTotal,
        codex: perProviderTotals.codex,
        claude: perProviderTotals.claude,
        antigravity: perProviderTotals.antigravity,
        calls: dayCalls,
        output: dayOutput,
      });

      if (dayTotal > 0) {
        overallActiveDates.push(date);
        if (
          dayTotal > overallPeak.total ||
          (dayTotal === overallPeak.total && dayCalls > overallPeak.calls) ||
          (dayTotal === overallPeak.total &&
            dayCalls === overallPeak.calls &&
            (overallPeak.date === null || date > overallPeak.date))
        ) {
          overallPeak = {
            date,
            total: dayTotal,
            calls: dayCalls,
            codex: perProviderTotals.codex,
            claude: perProviderTotals.claude,
            antigravity: perProviderTotals.antigravity,
          };
        }
      }
    }
  }

  // Step 5: Build provider summaries & streak metrics.
  const overallStreaks = computeStreaks(overallActiveDates, effectiveAsOfDate);

  /** @type {Record<import('./schema.mjs').ProviderName, import('./schema.mjs').ProviderSummary>} */
  const providers = {};
  let totalSessions = 0;

  for (const provider of PROVIDERS) {
    const pAcc = providerAcc[provider];
    const pStreaks = computeStreaks(pAcc.activeDates, effectiveAsOfDate);
    const pSessions = pAcc.seenHashes.size + pAcc.unhashedSessions;
    totalSessions += pSessions;

    providers[provider] = {
      label: PROVIDER_META[provider].label,
      modelFamily: PROVIDER_META[provider].modelFamily,
      totalTokens: pAcc.totalTokens,
      inputUncached: pAcc.inputUncached,
      inputCached: pAcc.inputCached,
      cacheWrite: pAcc.cacheWrite,
      outputTokens: pAcc.outputTokens,
      thinkingTokens: pAcc.thinkingTokens,
      cacheHitRatePct: computeCacheHitRatePct(
        pAcc.inputCached,
        pAcc.inputUncached,
        pAcc.cacheWrite,
      ),
      apiCalls: pAcc.apiCalls,
      sessions: pSessions,
      activeDays: pStreaks.activeDays,
      longestStreakDays: pStreaks.longestStreakDays,
      currentStreakDays: pStreaks.currentStreakDays,
      peakDay: pAcc.peakDay,
    };
  }

  const defaultScopeNote =
    machineCount > 1
      ? `Local telemetry across Codex, Claude, and Antigravity (${machineCount} machines)`
      : 'Local telemetry across Codex, Claude, and Antigravity';

  const ledger = {
    schemaVersion: SCHEMA_VERSION,
    updatedAt,
    scopeNote: options.scopeNote || defaultScopeNote,
    window: computeWindow(overallActiveDates, effectiveAsOfDate, options.weeks),
    machines: machineCount,
    totals: {
      totalTokens,
      inputUncached: totalInputUncached,
      inputCached: totalInputCached,
      cacheWrite: totalCacheWrite,
      outputTokens: totalOutputTokens,
      thinkingTokens: totalThinkingTokens,
      cacheHitRatePct: computeCacheHitRatePct(
        totalInputCached,
        totalInputUncached,
        totalCacheWrite,
      ),
      apiCalls: totalApiCalls,
      sessions: totalSessions,
      activeDays: overallStreaks.activeDays,
      longestStreakDays: overallStreaks.longestStreakDays,
      currentStreakDays: overallStreaks.currentStreakDays,
      peakDay: overallPeak,
    },
    providers,
    daily,
  };

  const validation = validateMergedLedger(ledger);
  if (!validation.ok) {
    throw new Error(`MergedLedger failed validation:\n- ${validation.errors.join('\n- ')}`);
  }

  return ledger;
}

/**
 * Loads, parses, and validates all `*.json` MachineShard files in a directory.
 * @param {string} dirPath
 * @returns {import('./schema.mjs').MachineShard[]}
 */
export function loadShardsFromDir(dirPath) {
  const entries = readdirSync(dirPath)
    .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
    .sort();

  const shards = [];
  for (const name of entries) {
    const fullPath = join(dirPath, name);
    const raw = JSON.parse(readFileSync(fullPath, 'utf8'));
    const check = validateMachineShard(raw);
    if (!check.ok) {
      throw new Error(`Invalid shard ${name}:\n- ${check.errors.join('\n- ')}`);
    }
    shards.push(raw);
  }
  return shards;
}
