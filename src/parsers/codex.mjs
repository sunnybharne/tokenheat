import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import {
  DailyBucketAccumulator,
  createDayFormatter,
  parseIsoMs,
  safeMtimeMs,
  toInt,
  walkFiles,
} from './common.mjs';

const UUID_FILE_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i;

const UUIDV7_MIN_MS = Date.UTC(2024, 0, 1);
const UUIDV7_MAX_MS = Date.UTC(2035, 0, 1);

/**
 * Extracts UTC Unix ms from a UUIDv7 string (used for real turn timestamps on
 * rewritten legacy Codex forked rollouts).
 * @param {unknown} uuid
 * @returns {number | null}
 */
export function uuidv7ToMs(uuid) {
  if (typeof uuid !== 'string' || uuid.length < 13) return null;
  const compact = uuid.replace(/-/g, '');
  if (compact.length < 12) return null;
  const hex12 = compact.slice(0, 12);
  if (!/^[0-9a-f]{12}$/i.test(hex12)) return null;
  const ms = Number.parseInt(hex12, 16);
  if (!Number.isSafeInteger(ms) || ms < UUIDV7_MIN_MS || ms > UUIDV7_MAX_MS) {
    return null;
  }
  return ms;
}

/**
 * Extracts a 5-component Codex token usage vector:
 * `[input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, total_tokens]`
 *
 * Note: In Codex, `input_tokens` includes `cached_input_tokens`, and
 * `output_tokens` includes `reasoning_output_tokens`.
 *
 * @param {Record<string, unknown> | null | undefined} u
 * @returns {[number, number, number, number, number]}
 */
function vec5(u) {
  if (!u || typeof u !== 'object') return [0, 0, 0, 0, 0];
  const inp = toInt(u.input_tokens);
  const cached = toInt(u.cached_input_tokens);
  const out = toInt(u.output_tokens);
  const reasoning = toInt(u.reasoning_output_tokens);
  const rawTotal = toInt(u.total_tokens);
  const total = rawTotal > 0 ? rawTotal : inp + out;
  return [inp, cached, out, reasoning, total];
}

/**
 * @param {[number, number, number, number, number]} v
 * @returns {string}
 */
function vecKey(v) {
  return `${v[0]},${v[1]},${v[2]},${v[3]},${v[4]}`;
}

/**
 * @param {[number, number, number, number, number]} a
 * @param {[number, number, number, number, number]} b
 * @returns {[number, number, number, number, number]}
 */
function subVec(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3], a[4] - b[4]];
}

/**
 * @param {[number, number, number, number, number]} a
 * @param {[number, number, number, number, number]} b
 * @returns {boolean}
 */
function vecEq(a, b) {
  return (
    a[0] === b[0] &&
    a[1] === b[1] &&
    a[2] === b[2] &&
    a[3] === b[3] &&
    a[4] === b[4]
  );
}

/**
 * Synthetic Codex compaction context-size estimate event where `input_tokens === 0`,
 * `output_tokens === 0`, and `total_tokens > 0` (not an API billing event).
 * @param {[number, number, number, number, number]} lv
 * @returns {boolean}
 */
function isSyntheticCompactionLast(lv) {
  return lv[0] === 0 && lv[2] === 0 && lv[4] > 0;
}

// Logs above these sizes on disk are streamed: Node cannot hold more than ~512 MB in one string.
const MAX_WHOLE_FILE_BYTES = 200 * 1024 * 1024;
const MAX_WHOLE_ZST_BYTES = 16 * 1024 * 1024;

/**
 * Reads a `.jsonl` or `.jsonl.zst` rollout file into UTF-8 text.
 * Uses Node's built-in `zlib.zstdDecompressSync` (Node >= 22.15).
 * @param {string} filePath
 * @returns {string | null} `null` when the file is too big to read whole.
 */
function readRolloutText(filePath) {
  try {
    const isZst = filePath.endsWith('.zst');
    if (statSync(filePath).size > (isZst ? MAX_WHOLE_ZST_BYTES : MAX_WHOLE_FILE_BYTES)) return null;
    const bytes = readFileSync(filePath);
    return (isZst ? zlib.zstdDecompressSync(bytes) : bytes).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Calls `onLine(line, index)` for every line of a rollout file. Big files are read in pieces.
 * @param {string} filePath
 * @param {(line: string, index: number) => void} onLine
 */
export async function forEachRolloutLine(filePath, onLine) {
  const text = readRolloutText(filePath);
  if (text !== null) {
    text.split('\n').forEach(onLine);
    return;
  }

  let index = 0;
  /** @type {Buffer[]} */
  let unfinished = [];
  const splitLines = async (source) => {
    for await (const chunk of source) {
      let start = 0;
      let end = chunk.indexOf(10);
      while (end !== -1) {
        const piece = chunk.subarray(start, end);
        const line = unfinished.length > 0 ? Buffer.concat([...unfinished, piece]) : piece;
        unfinished = [];
        onLine(line.toString('utf8'), index);
        index += 1;
        start = end + 1;
        end = chunk.indexOf(10, start);
      }
      if (start < chunk.length) unfinished.push(chunk.subarray(start));
    }
  };

  try {
    const file = createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    if (filePath.endsWith('.zst')) await pipeline(file, zlib.createZstdDecompress(), splitLines);
    else await pipeline(file, splitLines);
  } catch {
    // Unreadable or cut-off file: keep the lines read so far.
  }
  if (unfinished.length > 0) onLine(Buffer.concat(unfinished).toString('utf8'), index);
}

/**
 * Discovers all Codex rollout files under `<codexDir>/sessions` and
 * `<codexDir>/archived_sessions`.
 * @param {string} codexDir
 * @returns {Map<string, { path: string, folder: 'sessions' | 'archived_sessions' }>}
 */
function discoverRollouts(codexDir) {
  /** @type {Map<string, { path: string, folder: 'sessions' | 'archived_sessions' }>} */
  const disk = new Map();
  /** @type {const} */
  const folders = ['sessions', 'archived_sessions'];

  for (const folder of folders) {
    const root = join(codexDir, folder);
    const files = walkFiles(
      root,
      (name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst'),
    );
    for (const fullPath of files) {
      const fn = basename(fullPath);
      const m = UUID_FILE_RE.exec(fn);
      const tid = m ? m[1] : fn;
      // Prefer active `sessions` over `archived_sessions` if a duplicate exists mid-archive.
      if (!disk.has(tid)) {
        disk.set(tid, { path: fullPath, folder });
      }
    }
  }

  return disk;
}

/**
 * Loads read-only thread metadata (`created_at`, `updated_at`) and fork parent edges
 * (`thread_spawn_edges`) from `~/.codex/state_5.sqlite` if available.
 * @param {string} codexDir
 * @returns {{
 *   dbThreads: Map<string, { createdAtSec: number | null, updatedAtSec: number | null }>,
 *   spawnEdges: Map<string, string>
 * }}
 */
function loadCodexStateDb(codexDir) {
  /** @type {Map<string, { createdAtSec: number | null, updatedAtSec: number | null }>} */
  const dbThreads = new Map();
  /** @type {Map<string, string>} */
  const spawnEdges = new Map();

  const dbPath = join(codexDir, 'state_5.sqlite');
  if (!existsSync(dbPath)) {
    return { dbThreads, spawnEdges };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT id, created_at, updated_at FROM threads').all();
      for (const r of rows) {
        if (typeof r.id === 'string' && r.id.length > 0) {
          dbThreads.set(r.id, {
            createdAtSec: typeof r.created_at === 'number' ? r.created_at : null,
            updatedAtSec: typeof r.updated_at === 'number' ? r.updated_at : null,
          });
        }
      }
    } catch {
      // Ignore missing threads table.
    }

    try {
      const edgeRows = db
        .prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges')
        .all();
      for (const r of edgeRows) {
        if (
          typeof r.child_thread_id === 'string' &&
          typeof r.parent_thread_id === 'string' &&
          r.child_thread_id.length > 0 &&
          r.parent_thread_id.length > 0
        ) {
          spawnEdges.set(r.child_thread_id, r.parent_thread_id);
        }
      }
    } catch {
      // Older Codex state DBs may not have thread_spawn_edges.
    }
  } catch {
    // Gracefully fall back to pure rollout parsing if SQLite is locked/corrupt.
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }

  return { dbThreads, spawnEdges };
}

/**
 * Parses a single Codex rollout file into raw `token_count` and `token_usage_record` events.
 * @param {string} tid
 * @param {string} filePath
 */
async function parseRolloutFile(tid, filePath) {
  /** @type {Record<string, unknown>} */
  let meta = {};
  let hasMeta = false;
  /** @type {Array<{ lineIdx: number, tsStr: string | null, tsMs: number | null, tv: [number, number, number, number, number], tvKey: string, lv: [number, number, number, number, number], turnMs: number | null }>} */
  const tcEvents = [];
  /** @type {Array<{ lineIdx: number, tsStr: string | null, tsMs: number | null, respId: string | null, v: [number, number, number, number, number], turnMs: number | null }>} */
  const turEvents = [];
  /** @type {string | null} */
  let firstTs = null;
  let distinctTsCount = 0;
  /** @type {Set<string>} */
  const totSet = new Set();

  /** @type {number | null} */
  let activeTurnMs = null;

  await forEachRolloutLine(filePath, (line, i) => {
    if (!line || line.charCodeAt(0) === 13) return;

    if (distinctTsCount < 2) {
      const tsIdx = line.indexOf('"timestamp"');
      if (tsIdx !== -1) {
        const colon = line.indexOf(':', tsIdx + 11);
        const q1 = colon !== -1 ? line.indexOf('"', colon + 1) : -1;
        const q2 = q1 !== -1 ? line.indexOf('"', q1 + 1) : -1;
        if (q2 !== -1) {
          const tsVal = line.slice(q1 + 1, q2);
          if (tsVal) {
            if (firstTs === null) {
              firstTs = tsVal;
              distinctTsCount = 1;
            } else if (tsVal !== firstTs) {
              distinctTsCount = 2;
            }
          }
        }
      }
    }

    // Fast-path: skip large response_item / tool-output lines that cannot carry
    // session metadata, turn context, or token usage events.
    if (
      !line.includes('"token_count"') &&
      !line.includes('"token_usage_record"') &&
      !line.includes('"turn_context"') &&
      (hasMeta || !line.includes('"session_meta"'))
    ) {
      return;
    }

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (!obj || typeof obj !== 'object') return;

    const t = obj.type;
    const tsStr = typeof obj.timestamp === 'string' ? obj.timestamp : null;
    if (tsStr && distinctTsCount < 2) {
      if (firstTs === null) {
        firstTs = tsStr;
        distinctTsCount = 1;
      } else if (tsStr !== firstTs) {
        distinctTsCount = 2;
      }
    }
    const p = obj.payload;

    if (t === 'session_meta' && !hasMeta && p && typeof p === 'object') {
      meta = p;
      hasMeta = true;
    } else if (t === 'turn_context' && p && typeof p === 'object') {
      activeTurnMs = uuidv7ToMs(p.turn_id);
    } else if (t === 'token_usage_record' && p && typeof p === 'object') {
      const v = vec5(p.usage);
      turEvents.push({
        lineIdx: i,
        tsStr,
        tsMs: parseIsoMs(tsStr),
        respId: typeof p.response_id === 'string' && p.response_id ? p.response_id : null,
        v,
        turnMs: activeTurnMs,
      });
    } else if (t === 'event_msg' && p && typeof p === 'object' && p.type === 'token_count') {
      const info = p.info;
      if (!info || typeof info !== 'object') return;
      const tv = vec5(info.total_token_usage);
      const lv = vec5(info.last_token_usage);
      const tvKey = vecKey(tv);
      totSet.add(tvKey);
      tcEvents.push({
        lineIdx: i,
        tsStr,
        tsMs: parseIsoMs(tsStr),
        tv,
        tvKey,
        lv,
        turnMs: activeTurnMs,
      });
    }
  });

  return {
    tid,
    path: filePath,
    meta,
    tcEvents,
    turEvents,
    singleTsRewritten: distinctTsCount <= 1,
    totSet,
  };
}

/**
 * Distributes a pruned pre-compaction delta proportionally across hourly slices in
 * `[startMs, endMs]`, bucketed by local calendar day in `timezone`, while preserving
 * exact integer totals.
 *
 * @param {[number, number, number, number, number]} deltaVec
 * @param {number} startMs
 * @param {number} endMs
 * @param {(ms: number) => string | null} formatDay
 * @param {DailyBucketAccumulator} acc
 * @param {string} sessionId
 */
function distributePrunedDelta(deltaVec, startMs, endMs, formatDay, acc, sessionId) {
  const safeStart = startMs;
  const safeEnd = endMs > startMs ? endMs : startMs + 1000;
  const totalMs = safeEnd - safeStart;

  // Slice by UTC hour boundaries (exact duration weights mapped into local calendar day).
  /** @type {Array<{ dayKey: string, frac: number }>} */
  const slices = [];
  const HOUR_MS = 3_600_000;
  let cur = safeStart;
  while (cur < safeEnd) {
    const nextHr = Math.floor(cur / HOUR_MS) * HOUR_MS + HOUR_MS;
    const segEnd = Math.min(safeEnd, nextHr);
    const dur = segEnd - cur;
    if (dur > 0) {
      const dayKey = formatDay(cur);
      if (dayKey) {
        slices.push({ dayKey, frac: dur / totalMs });
      }
    }
    cur = segEnd;
  }

  if (slices.length === 0) {
    const fallbackDay = formatDay(safeStart);
    if (fallbackDay) {
      const inpUncached = Math.max(0, deltaVec[0] - deltaVec[1]);
      acc.add(fallbackDay, {
        inputUncached: inpUncached,
        inputCached: deltaVec[1],
        cacheWrite: 0,
        output: deltaVec[2],
        thinking: deltaVec[3],
        total: deltaVec[4],
        calls: 0,
        sessionId,
      });
    }
    return;
  }

  // Merge adjacent slices that fall on the same local day to minimize rounding drift.
  /** @type {Array<{ dayKey: string, frac: number }>} */
  const daySlices = [];
  for (const s of slices) {
    const last = daySlices[daySlices.length - 1];
    if (last && last.dayKey === s.dayKey) {
      last.frac += s.frac;
    } else {
      daySlices.push({ dayKey: s.dayKey, frac: s.frac });
    }
  }

  const allocated = [0, 0, 0, 0, 0];
  for (let idx = 0; idx < daySlices.length; idx += 1) {
    const { dayKey, frac } = daySlices[idx];
    /** @type {[number, number, number, number, number]} */
    let part;
    if (idx === daySlices.length - 1) {
      part = [
        deltaVec[0] - allocated[0],
        deltaVec[1] - allocated[1],
        deltaVec[2] - allocated[2],
        deltaVec[3] - allocated[3],
        deltaVec[4] - allocated[4],
      ];
    } else {
      const p0 = Math.round(deltaVec[0] * frac);
      const p1 = Math.min(p0, Math.round(deltaVec[1] * frac));
      const p2 = Math.round(deltaVec[2] * frac);
      const p3 = Math.min(p2, Math.round(deltaVec[3] * frac));
      const p4 = p0 + p2;
      part = [p0, p1, p2, p3, p4];
      for (let k = 0; k < 5; k += 1) allocated[k] += part[k];
    }

    acc.add(dayKey, {
      inputUncached: Math.max(0, part[0] - part[1]),
      inputCached: part[1],
      cacheWrite: 0,
      output: part[2],
      thinking: part[3],
      total: part[4],
      calls: 0,
      sessionId,
    });
  }

  const startDay = formatDay(safeStart);
  const endDay = formatDay(safeEnd);
  if (startDay) acc.addSessionOnly(startDay, sessionId);
  if (endDay) acc.addSessionOnly(endDay, sessionId);
}

/**
 * Scans optional additive Pi Coding Agent sessions (`~/.pi/agent/sessions/**\/*.jsonl`)
 * that called OpenAI/Codex via OAuth directly without writing to `~/.codex`.
 *
 * @param {string} piDir
 * @param {(ms: number) => string | null} formatDay
 * @param {DailyBucketAccumulator} acc
 * @param {Set<string>} seenRespIds
 */
function scanPiCodexSessions(piDir, formatDay, acc, seenRespIds) {
  if (!piDir || !existsSync(piDir)) return;
  const files = walkFiles(piDir, (name) => name.endsWith('.jsonl'));

  for (const fp of files) {
    let text;
    try {
      text = readFileSync(fp, 'utf8');
    } catch {
      continue;
    }

    const relId = `pi:${relative(piDir, fp) || basename(fp)}`;
    const fallbackMtime = safeMtimeMs(fp);
    const lines = text.split('\n');

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line || line.charCodeAt(0) === 13) continue;
      if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || obj.type !== 'message') continue;
      const msg = obj.message;
      if (!msg || typeof msg !== 'object' || msg.role !== 'assistant') continue;
      const usage = msg.usage;
      if (!usage || typeof usage !== 'object') continue;

      // Only attribute OpenAI / Codex OAuth calls to the codex provider.
      const providerStr = typeof msg.provider === 'string' ? msg.provider : '';
      const apiStr = typeof msg.api === 'string' ? msg.api : '';
      if (
        providerStr &&
        !/openai|codex/i.test(providerStr) &&
        !/openai|codex/i.test(apiStr)
      ) {
        continue;
      }

      const respId = typeof msg.responseId === 'string' && msg.responseId ? msg.responseId : null;
      if (respId) {
        if (seenRespIds.has(respId)) continue;
        seenRespIds.add(respId);
      }

      const tsMs =
        parseIsoMs(obj.timestamp) ??
        (typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)
          ? msg.timestamp
          : null) ??
        fallbackMtime;
      if (tsMs === null) continue;

      const dayKey = formatDay(tsMs);
      if (!dayKey) continue;

      // Pi records uncached input separately from cacheRead.
      const inputUncached = toInt(usage.input);
      const output = toInt(usage.output);
      const inputCached = toInt(usage.cacheRead);
      const cacheWrite = toInt(usage.cacheWrite);
      const thinking = toInt(usage.reasoning);
      const componentTotal = inputUncached + inputCached + cacheWrite + output;
      const total = Math.max(toInt(usage.totalTokens), componentTotal);

      acc.add(dayKey, {
        inputUncached,
        inputCached,
        cacheWrite,
        output,
        thinking,
        total,
        calls: 1,
        sessionId: relId,
      });
    }
  }
}

/**
 * Forensic parser for local Codex (OpenAI) rollouts (`~/.codex/sessions` +
 * `~/.codex/archived_sessions`, `.jsonl` + `.jsonl.zst`) with `state_5.sqlite`
 * `thread_spawn_edges` fork deduplication, resume-reset recovery, unmatched
 * `token_usage_record` compaction capture, and optional additive Pi Codex OAuth sessions.
 *
 * @param {{
 *   homeDir?: string,
 *   codexDir?: string,
 *   piDir?: string,
 *   includePi?: boolean,
 *   salt?: string,
 *   timezone?: string,
 * }} [options={}]
 * @returns {Promise<Record<string, import('../schema.mjs').ProviderDay>>}
 */
export async function parseCodex(options = {}) {
  const home = options.homeDir || homedir();
  const codexDir = options.codexDir || join(home, '.codex');
  const piDir = options.piDir || join(home, '.pi', 'agent', 'sessions');
  const includePi = options.includePi !== false;
  const formatDay = createDayFormatter(options.timezone);
  const acc = new DailyBucketAccumulator(options.salt || '');
  /** @type {Set<string>} */
  const seenRespIds = new Set();

  if (existsSync(codexDir)) {
    const disk = discoverRollouts(codexDir);
    const { dbThreads, spawnEdges } = loadCodexStateDb(codexDir);

    // First pass: parse every rollout so parent lookup tables (`totSet`, `tcEvents`) exist.
    /** @type {Map<string, Awaited<ReturnType<typeof parseRolloutFile>>>} */
    const parsed = new Map();
    for (const [tid, { path: filePath }] of disk.entries()) {
      parsed.set(tid, await parseRolloutFile(tid, filePath));
    }

    /**
     * Finds the parent thread's cumulative `total_token_usage` vector at or before
     * the child's fork timestamp.
     * @param {string | null} pid
     * @param {string | null} childMetaTsStr
     * @param {number | null} childMetaMs
     * @returns {[number, number, number, number, number] | null}
     */
    function parentVecAtFork(pid, childMetaTsStr, childMetaMs) {
      if (!pid) return null;
      const p = parsed.get(pid);
      if (!p || p.singleTsRewritten || p.tcEvents.length === 0) return null;
      /** @type {[number, number, number, number, number] | null} */
      let res = null;
      for (const ev of p.tcEvents) {
        let le = false;
        if (ev.tsStr && childMetaTsStr) {
          le = ev.tsStr <= childMetaTsStr;
        } else if (ev.tsMs !== null && childMetaMs !== null) {
          le = ev.tsMs <= childMetaMs;
        }
        if (le) {
          res = ev.tv;
        } else {
          break;
        }
      }
      return res;
    }

    // Second pass: forensic fork dedup, resume-reset recovery, and unmatched TURs.
    for (const [tid, pdata] of parsed.entries()) {
      const { meta, tcEvents: tcs, turEvents: turs } = pdata;
      const db = dbThreads.get(tid);

      const metaForkPid =
        typeof meta.forked_from_id === 'string' && meta.forked_from_id.length > 0
          ? meta.forked_from_id
          : null;
      const edgePid = spawnEdges.get(tid) || null;
      const pid = metaForkPid || edgePid;
      const isFork = Boolean(metaForkPid || edgePid);

      const metaTsStr = typeof meta.timestamp === 'string' ? meta.timestamp : null;
      const metaParsedMs = parseIsoMs(metaTsStr);
      const fileMtime = safeMtimeMs(pdata.path);
      const createdMs =
        db?.createdAtSec != null
          ? db.createdAtSec * 1000
          : (metaParsedMs ?? fileMtime ?? Date.now());
      const updatedMs = db?.updatedAtSec != null ? db.updatedAtSec * 1000 : createdMs;
      const metaMs = metaParsedMs ?? createdMs;

      /** @type {typeof tcs} */
      const ownTcs = [];
      /** @type {[number, number, number, number, number]} */
      let prunedDelta = [0, 0, 0, 0, 0];
      let cutoffLineIdx = -1;

      if (tcs.length > 0) {
        const firstTv = tcs[0].tv;
        const firstLv = tcs[0].lv;
        const baselineTot = firstTv[4] - firstLv[4];
        const pTotSet = isFork && pid && parsed.has(pid) ? parsed.get(pid).totSet : null;
        const firstMatchesParent = Boolean(pTotSet && pTotSet.has(tcs[0].tvKey));

        if (!isFork || (baselineTot === 0 && !firstMatchesParent)) {
          // Non-forked session (including resume-reset sessions!) or clean 0-baseline fork.
          /** @type {string | null} */
          let prevTvKey = null;
          for (const ev of tcs) {
            if (prevTvKey !== null && ev.tvKey === prevTvKey) continue;
            if (isSyntheticCompactionLast(ev.lv)) {
              prevTvKey = ev.tvKey;
              continue;
            }
            prevTvKey = ev.tvKey;
            ownTcs.push(ev);
          }
        } else {
          // Legacy forked session inheriting parent's cumulative `total_token_usage`
          // (or copying the parent's prefix verbatim starting from the parent's first call).
          let lastMatchIdx = -1;
          if (pTotSet && pTotSet.size > 0) {
            for (let idx = 0; idx < tcs.length; idx += 1) {
              if (pTotSet.has(tcs[idx].tvKey)) {
                lastMatchIdx = idx;
              }
            }
          }

          if (lastMatchIdx >= 0) {
            // Case A: Copied parent events overlapped parent's totSet -> skip copied prefix.
            cutoffLineIdx = tcs[lastMatchIdx].lineIdx;
            let prevTvKey = tcs[lastMatchIdx].tvKey;
            for (let idx = lastMatchIdx + 1; idx < tcs.length; idx += 1) {
              const ev = tcs[idx];
              if (ev.tvKey === prevTvKey) continue;
              if (isSyntheticCompactionLast(ev.lv)) {
                prevTvKey = ev.tvKey;
                continue;
              }
              prevTvKey = ev.tvKey;
              ownTcs.push(ev);
            }
          } else {
            const pfVec = parentVecAtFork(pid, metaTsStr, metaMs);
            if (pfVec !== null) {
              // Case B: Depth-1 fork with known parent@fork vector (exact or compacted-pruned).
              /** @type {[number, number, number, number, number]} */
              let baseVec;
              let startIdx;
              /** @type {string | null} */
              let prevTvKey;

              if (isSyntheticCompactionLast(firstLv)) {
                baseVec = firstTv;
                startIdx = 1;
                prevTvKey = tcs[0].tvKey;
              } else {
                baseVec = subVec(firstTv, firstLv);
                startIdx = 0;
                prevTvKey = null;
              }

              for (let idx = startIdx; idx < tcs.length; idx += 1) {
                const ev = tcs[idx];
                if (prevTvKey !== null && ev.tvKey === prevTvKey) continue;
                if (isSyntheticCompactionLast(ev.lv)) {
                  prevTvKey = ev.tvKey;
                  continue;
                }
                prevTvKey = ev.tvKey;
                ownTcs.push(ev);
              }

              if (!vecEq(baseVec, pfVec)) {
                const candidate = subVec(baseVec, pfVec);
                if (
                  candidate[0] >= 0 &&
                  candidate[1] >= 0 &&
                  candidate[2] >= 0 &&
                  candidate[3] >= 0 &&
                  candidate[4] >= 0 &&
                  candidate[1] <= candidate[0] &&
                  candidate[3] <= candidate[2]
                ) {
                  prunedDelta = candidate;
                }
              }
            } else {
              // Case C: Depth-2 fork (or parent missing/rewritten) -> filter turns preceding fork timestamp.
              /** @type {string | null} */
              let prevTvKey = null;
              for (const ev of tcs) {
                if (ev.turnMs !== null && ev.turnMs < metaMs - 2000) {
                  cutoffLineIdx = Math.max(cutoffLineIdx, ev.lineIdx);
                  prevTvKey = ev.tvKey;
                  continue;
                }
                if (prevTvKey !== null && ev.tvKey === prevTvKey) continue;
                if (isSyntheticCompactionLast(ev.lv)) {
                  prevTvKey = ev.tvKey;
                  continue;
                }
                prevTvKey = ev.tvKey;
                ownTcs.push(ev);
              }
            }
          }
        }
      }

      // Unmatched `token_usage_record` calls (compactions + final/aborted calls not folded into token_count).
      /** @type {typeof turs} */
      const unmatchedTurs = [];
      for (const tur of turs) {
        if (tur.lineIdx <= cutoffLineIdx) continue;
        if (tur.respId) {
          if (seenRespIds.has(tur.respId)) continue;
          seenRespIds.add(tur.respId);
        }
        let matched = false;
        for (let idx = 0; idx < tcs.length; idx += 1) {
          const ti = tcs[idx].lineIdx;
          if (ti > tur.lineIdx && ti <= tur.lineIdx + 20 && tcs[idx].lv[4] === tur.v[4]) {
            matched = true;
            break;
          }
        }
        if (!matched) {
          unmatchedTurs.push(tur);
        }
      }

      // 1) Aggregate own `token_count` events.
      /** @type {number | null} */
      let sessFirstMs = null;
      for (const ev of ownTcs) {
        const evMs =
          pdata.singleTsRewritten && ev.turnMs !== null
            ? ev.turnMs
            : (ev.tsMs ?? ev.turnMs ?? createdMs);
        if (sessFirstMs === null || evMs < sessFirstMs) {
          sessFirstMs = evMs;
        }
        const dayKey = formatDay(evMs);
        if (!dayKey) continue;

        const lv = ev.lv;
        acc.add(dayKey, {
          inputUncached: Math.max(0, lv[0] - lv[1]),
          inputCached: lv[1],
          cacheWrite: 0,
          output: lv[2],
          thinking: lv[3],
          total: lv[4],
          calls: 1,
          sessionId: tid,
        });
      }

      // 2) Distribute pruned pre-compaction delta (compacted legacy depth-1 forks).
      if (prunedDelta[4] > 0) {
        const firstKeptMs =
          sessFirstMs !== null && sessFirstMs > createdMs ? sessFirstMs : updatedMs;
        distributePrunedDelta(prunedDelta, createdMs, firstKeptMs, formatDay, acc, tid);
      }

      // 3) Aggregate unmatched `token_usage_record` compaction calls.
      for (const tur of unmatchedTurs) {
        const evMs = tur.tsMs ?? tur.turnMs ?? createdMs;
        const dayKey = formatDay(evMs);
        if (!dayKey) continue;
        const v = tur.v;
        acc.add(dayKey, {
          inputUncached: Math.max(0, v[0] - v[1]),
          inputCached: v[1],
          cacheWrite: 0,
          output: v[2],
          thinking: v[3],
          total: v[4],
          calls: 1,
          sessionId: tid,
        });
      }
    }
  }

  if (includePi) {
    scanPiCodexSessions(piDir, formatDay, acc, seenRespIds);
  }

  return acc.toProviderDays();
}
