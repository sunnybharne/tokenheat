import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DailyBucketAccumulator,
  createDayFormatter,
  safeMtimeMs,
  toInt,
} from './common.mjs';

const UTF8 = new TextDecoder('utf-8');

/**
 * Decodes an unsigned protobuf varint using BigInt so 64-bit values never suffer
 * 32-bit JS bitwise truncation.
 *
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {[number, number]} `[value, nextOffset]`
 */
export function decodeVarint(buf, offset) {
  let val = 0n;
  let shift = 0n;
  let i = offset;
  const n = buf.length;
  while (i < n) {
    const b = buf[i];
    i += 1;
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return [Number(val), i];
    }
    shift += 7n;
    if (shift > 70n) {
      throw new RangeError('Protobuf varint exceeds 10 bytes');
    }
  }
  throw new RangeError('Truncated protobuf varint');
}

/**
 * Zero-dependency protobuf wire-format field reader.
 * Returns tuples `[fieldNumber, wireType, value]`:
 * - wireType 0 (varint): number
 * - wireType 1 (64-bit): Uint8Array(8)
 * - wireType 2 (length-delimited): Uint8Array
 * - wireType 5 (32-bit): Uint8Array(4)
 *
 * @param {Uint8Array} buf
 * @returns {Array<[number, number, number | Uint8Array]>}
 */
export function parseProtoFields(buf) {
  /** @type {Array<[number, number, number | Uint8Array]>} */
  const out = [];
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const [tag, nextIdx] = decodeVarint(buf, i);
    i = nextIdx;
    const fnum = Math.floor(tag / 8);
    const wtype = tag & 7;
    if (wtype === 0) {
      const [val, afterVal] = decodeVarint(buf, i);
      i = afterVal;
      out.push([fnum, 0, val]);
    } else if (wtype === 1) {
      if (i + 8 > n) throw new RangeError('Truncated fixed64 field');
      out.push([fnum, 1, buf.subarray(i, i + 8)]);
      i += 8;
    } else if (wtype === 2) {
      const [len, afterLen] = decodeVarint(buf, i);
      i = afterLen;
      if (len < 0 || i + len > n) throw new RangeError('Truncated length-delimited field');
      out.push([fnum, 2, buf.subarray(i, i + len)]);
      i += len;
    } else if (wtype === 5) {
      if (i + 4 > n) throw new RangeError('Truncated fixed32 field');
      out.push([fnum, 5, buf.subarray(i, i + 4)]);
      i += 4;
    } else {
      throw new RangeError(`Unsupported protobuf wire type: ${wtype}`);
    }
  }
  return out;
}

/**
 * Parses a `google.protobuf.Timestamp` message into Unix milliseconds.
 * @param {Uint8Array} buf
 * @returns {number | null}
 */
export function parseProtoTimestampMs(buf) {
  let secs = 0;
  let nanos = 0;
  for (const [fn, wt, val] of parseProtoFields(buf)) {
    if (fn === 1 && wt === 0 && typeof val === 'number') secs = val;
    else if (fn === 2 && wt === 0 && typeof val === 'number') nanos = val;
  }
  if (secs <= 0) return null;
  return secs * 1000 + Math.floor(nanos / 1e6);
}

/**
 * Decodes Antigravity's `TokenUsage` protobuf (`gen_metadata.f1.f4` or `steps.metadata.f9`):
 * - `f2`: uncached input tokens
 * - `f3`: total output tokens (includes thinking)
 * - `f4`: cache creation tokens
 * - `f5`: cache read tokens
 * - `f7`: `response_id` string
 * - `f9`: thinking tokens
 *
 * @param {Uint8Array} buf
 */
export function parseTokenUsage(buf) {
  const usage = {
    inputUncached: 0,
    output: 0,
    cacheWrite: 0,
    inputCached: 0,
    thinking: 0,
    responseId: '',
  };

  for (const [fn, wt, val] of parseProtoFields(buf)) {
    if (wt === 0 && typeof val === 'number') {
      if (fn === 2) usage.inputUncached = toInt(val);
      else if (fn === 3) usage.output = toInt(val);
      else if (fn === 4) usage.cacheWrite = toInt(val);
      else if (fn === 5) usage.inputCached = toInt(val);
      else if (fn === 9) usage.thinking = toInt(val);
    } else if (wt === 2 && fn === 7 && val instanceof Uint8Array) {
      usage.responseId = UTF8.decode(val);
    }
  }

  return usage;
}

/**
 * Decodes a `gen_metadata.data` protobuf row into `{ usage, stepIndices }`.
 * @param {Uint8Array} blob
 */
export function parseGenMetadataRow(blob) {
  /** @type {ReturnType<typeof parseTokenUsage> | null} */
  let usage = null;
  /** @type {number[]} */
  const stepIndices = [];

  for (const [fn, wt, val] of parseProtoFields(blob)) {
    if (fn === 2 && wt === 2 && val instanceof Uint8Array) {
      let i = 0;
      while (i < val.length) {
        const [v, next] = decodeVarint(val, i);
        stepIndices.push(v);
        i = next;
      }
    } else if (fn === 1 && wt === 2 && val instanceof Uint8Array) {
      for (const [mf, mwt, mval] of parseProtoFields(val)) {
        if (mf === 4 && mwt === 2 && mval instanceof Uint8Array) {
          usage = parseTokenUsage(mval);
        }
      }
    }
  }

  return { usage, stepIndices };
}

/**
 * Decodes a `steps.metadata` protobuf blob into timestamps (`f1`, `f7`/`f8`)
 * and optional inline `TokenUsage` (`f9`, e.g., `CHECKPOINT` compaction calls).
 * @param {Uint8Array | null | undefined} blob
 */
export function parseStepMetadata(blob) {
  const res = {
    createdAtMs: /** @type {number | null} */ (null),
    completedAtMs: /** @type {number | null} */ (null),
    usage: /** @type {ReturnType<typeof parseTokenUsage> | null} */ (null),
  };
  if (!blob || blob.length === 0) return res;

  for (const [fn, wt, val] of parseProtoFields(blob)) {
    if (wt !== 2 || !(val instanceof Uint8Array)) continue;
    if (fn === 1) {
      res.createdAtMs = parseProtoTimestampMs(val);
    } else if ((fn === 7 || fn === 8) && res.completedAtMs === null) {
      res.completedAtMs = parseProtoTimestampMs(val);
    } else if (fn === 9) {
      const u = parseTokenUsage(val);
      if (u.inputUncached || u.output || u.inputCached || u.cacheWrite) {
        res.usage = u;
      }
    }
  }

  return res;
}

/**
 * Extracts `created_at` (`f2`) from `trajectory_metadata_blob.data` as fallback timestamp.
 * @param {Uint8Array | null | undefined} blob
 * @returns {number | null}
 */
function parseTrajectoryCreatedAtMs(blob) {
  if (!blob || blob.length === 0) return null;
  try {
    for (const [fn, wt, val] of parseProtoFields(blob)) {
      if (fn === 2 && wt === 2 && val instanceof Uint8Array) {
        return parseProtoTimestampMs(val);
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Converts a SQLite BLOB result into a Uint8Array (or null).
 * @param {unknown} value
 * @returns {Uint8Array | null}
 */
function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function listDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function lastWriteMs(dbPath) {
  return Math.max(safeMtimeMs(dbPath) ?? 0, safeMtimeMs(`${dbPath}-wal`) ?? 0);
}

/**
 * Folders that hold Antigravity conversations: Antigravity's own, plus the separate profiles
 * T3 Code and its forks keep in `~/.<app>/userdata/providers/antigravity/<id>`.
 * @param {string} [home]
 * @returns {string[]}
 */
export function antigravityConversationDirs(home = homedir()) {
  const dirs = ['antigravity', 'antigravity-cli', 'antigravity-ide'].map((name) =>
    join(home, '.gemini', name, 'conversations'),
  );
  for (const app of listDirs(home)) {
    if (!app.startsWith('.')) continue;
    const profiles = join(home, app, 'userdata', 'providers', 'antigravity');
    for (const id of listDirs(profiles)) {
      dirs.push(join(profiles, id, 'antigravity-acp', 'conversations'));
    }
  }
  return dirs;
}

/**
 * Forensic parser for local Google Antigravity App & CLI SQLite conversation databases:
 * - `~/.gemini/antigravity/conversations/*.db`
 * - `~/.gemini/antigravity-cli/conversations/*.db`
 *
 * Opens every SQLite database read-only via built-in `node:sqlite`, decodes `gen_metadata.data`
 * and `steps.metadata` protobuf blobs, merges them on `response_id` without double counting
 * (preserving `CHECKPOINT` compaction calls found only in `steps.metadata.f9`), and buckets
 * usage by exact step timestamp.
 *
 * @param {{
 *   homeDir?: string,
 *   antigravityDirs?: string[],
 *   salt?: string,
 *   timezone?: string,
 * }} [options={}]
 * @returns {Record<string, import('../schema.mjs').ProviderDay>}
 */
export function parseAntigravity(options = {}) {
  const home = options.homeDir || homedir();
  const dirs = Array.isArray(options.antigravityDirs)
    ? options.antigravityDirs
    : antigravityConversationDirs(home);

  const formatDay = createDayFormatter(options.timezone);
  const acc = new DailyBucketAccumulator(options.salt || '');

  /** @type {Map<string, string>} */
  const dbFiles = new Map();
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    let names;
    try {
      names = readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.db')) continue;
      // The same conversation can sit in two profiles; the one written last is the fullest.
      const cid = basename(name, '.db');
      const dbPath = join(dir, name);
      const known = dbFiles.get(cid);
      if (!known || lastWriteMs(dbPath) > lastWriteMs(known)) {
        dbFiles.set(cid, dbPath);
      }
    }
  }

  for (const [cid, dbPath] of dbFiles.entries()) {
    const fallbackMtime = safeMtimeMs(dbPath);
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });

      /** @type {number | null} */
      let trajCreatedAtMs = null;
      try {
        const tmRow = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
        const tmBytes = toBytes(tmRow?.data);
        if (tmBytes) trajCreatedAtMs = parseTrajectoryCreatedAtMs(tmBytes);
      } catch {
        // Optional table.
      }

      /** @type {Array<ReturnType<typeof parseGenMetadataRow>>} */
      const genList = [];
      try {
        const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all();
        for (const row of genRows) {
          const bytes = toBytes(row.data);
          if (!bytes) continue;
          try {
            genList.push(parseGenMetadataRow(bytes));
          } catch {
            // Skip malformed protobuf row.
          }
        }
      } catch {
        // DB may lack gen_metadata table.
      }

      /** @type {Map<number, ReturnType<typeof parseStepMetadata>>} */
      const stepByIdx = new Map();
      /** @type {Map<string, ReturnType<typeof parseStepMetadata>>} */
      const stepUsageByRid = new Map();
      /** @type {Array<ReturnType<typeof parseStepMetadata>>} */
      const stepUsageUnkeyed = [];
      /** @type {number[]} */
      const stepTimestamps = [];

      try {
        const stepRows = db.prepare('SELECT idx, metadata FROM steps ORDER BY idx').all();
        for (const row of stepRows) {
          const sidx = typeof row.idx === 'number' ? row.idx : Number(row.idx);
          const bytes = toBytes(row.metadata);
          let sm;
          try {
            sm = parseStepMetadata(bytes);
          } catch {
            continue;
          }
          stepByIdx.set(sidx, sm);
          const ts = sm.createdAtMs ?? sm.completedAtMs;
          if (ts !== null) stepTimestamps.push(ts);
          if (sm.usage) {
            if (sm.usage.responseId) {
              stepUsageByRid.set(sm.usage.responseId, sm);
            } else {
              stepUsageUnkeyed.push(sm);
            }
          }
        }
      } catch {
        // DB may lack steps table.
      }

      // Merge gen_metadata + steps.metadata.f9 deduplicated by response_id.
      /** @type {Set<string>} */
      const seenRids = new Set();

      /**
       * @param {ReturnType<typeof parseTokenUsage>} u
       * @param {number | null} tsMs
       */
      function recordCall(u, tsMs) {
        const effectiveTs = tsMs ?? trajCreatedAtMs ?? fallbackMtime;
        if (effectiveTs === null) return;
        const dayKey = formatDay(effectiveTs);
        if (!dayKey) return;

        // Antigravity `output` (f3) already includes `thinking` (f9).
        const total = u.inputUncached + u.inputCached + u.cacheWrite + u.output;
        acc.add(dayKey, {
          inputUncached: u.inputUncached,
          inputCached: u.inputCached,
          cacheWrite: u.cacheWrite,
          output: u.output,
          thinking: u.thinking,
          total,
          calls: 1,
          sessionId: cid,
        });
      }

      for (const gm of genList) {
        const u = gm.usage;
        if (!u) continue;
        const rid = u.responseId;
        if (rid) {
          if (seenRids.has(rid)) continue;
          seenRids.add(rid);
        }

        /** @type {number | null} */
        let tsMs = null;
        if (rid && stepUsageByRid.has(rid)) {
          const sm = stepUsageByRid.get(rid);
          tsMs = sm?.createdAtMs ?? sm?.completedAtMs ?? null;
        }
        if (tsMs === null && gm.stepIndices.length > 0) {
          for (const si of gm.stepIndices) {
            const sm = stepByIdx.get(si);
            if (sm?.createdAtMs != null) {
              tsMs = sm.createdAtMs;
              break;
            }
          }
        }
        if (tsMs === null && stepTimestamps.length > 0) {
          tsMs = stepTimestamps[0];
        }

        recordCall(u, tsMs);
      }

      // Include step usages absent from gen_metadata (e.g. CHECKPOINT compactions).
      for (const [rid, sm] of stepUsageByRid.entries()) {
        if (seenRids.has(rid) || !sm.usage) continue;
        seenRids.add(rid);
        recordCall(sm.usage, sm.createdAtMs ?? sm.completedAtMs);
      }

      for (const sm of stepUsageUnkeyed) {
        if (!sm.usage) continue;
        recordCall(sm.usage, sm.createdAtMs ?? sm.completedAtMs);
      }
    } catch {
      // Skip unreadable/corrupt DB without failing the entire scan.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error.
      }
    }
  }

  return acc.toProviderDays();
}
