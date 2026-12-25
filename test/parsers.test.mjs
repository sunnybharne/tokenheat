import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import zlib from 'node:zlib';
import { mergeShards } from '../src/merge.mjs';
import {
  antigravityConversationDirs,
  decodeVarint,
  parseAntigravity,
  parseGenMetadataRow,
  parseProtoFields,
  parseStepMetadata,
  parseTokenUsage,
} from '../src/parsers/antigravity.mjs';
import { parseClaude } from '../src/parsers/claude.mjs';
import { parseCodex, uuidv7ToMs } from '../src/parsers/codex.mjs';
import { scanAllLocal } from '../src/parsers/index.mjs';
import { auditPrivacy, hashSessionId, validateMachineShard } from '../src/schema.mjs';

// ---------------------------------------------------------------------------
// Minimal protobuf wire encoder for synthetic Antigravity fixture tests
// ---------------------------------------------------------------------------

function encodeVarint(val) {
  let n = BigInt(val);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Uint8Array.from(bytes);
}

function concatBytes(parts) {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function pbVarint(fieldNum, value) {
  return concatBytes([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function pbBytes(fieldNum, bytes) {
  return concatBytes([encodeVarint((fieldNum << 3) | 2), encodeVarint(bytes.length), bytes]);
}

function pbString(fieldNum, str) {
  return pbBytes(fieldNum, new TextEncoder().encode(str));
}

function pbTimestamp(unixSeconds, nanos = 0) {
  const parts = [pbVarint(1, unixSeconds)];
  if (nanos > 0) parts.push(pbVarint(2, nanos));
  return concatBytes(parts);
}

function pbTokenUsage({
  inputUncached = 0,
  output = 0,
  cacheWrite = 0,
  inputCached = 0,
  thinking = 0,
  responseId = '',
}) {
  const parts = [];
  if (inputUncached) parts.push(pbVarint(2, inputUncached));
  if (output) parts.push(pbVarint(3, output));
  if (cacheWrite) parts.push(pbVarint(4, cacheWrite));
  if (inputCached) parts.push(pbVarint(5, inputCached));
  if (responseId) parts.push(pbString(7, responseId));
  if (thinking) parts.push(pbVarint(9, thinking));
  return concatBytes(parts);
}

function makeUuidV7(ms, tail = '00000000000000000000') {
  const hex = BigInt(ms).toString(16).padStart(12, '0');
  const full = `${hex}7${tail.slice(1, 20)}`.slice(0, 32);
  return `${full.slice(0, 8)}-${full.slice(8, 12)}-${full.slice(12, 16)}-${full.slice(16, 20)}-${full.slice(20, 32)}`;
}

function makeTmpDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeJsonl(filePath, objects, { zstd = false } = {}) {
  const text = `${objects.map((o) => JSON.stringify(o)).join('\n')}\n`;
  if (zstd) {
    writeFileSync(filePath, zlib.zstdCompressSync(Buffer.from(text, 'utf8')));
  } else {
    writeFileSync(filePath, text, 'utf8');
  }
}

function sumProviderDays(days) {
  let inputUncached = 0;
  let inputCached = 0;
  let cacheWrite = 0;
  let output = 0;
  let thinking = 0;
  let total = 0;
  let calls = 0;
  const hashes = new Set();
  for (const d of Object.values(days)) {
    inputUncached += d.inputUncached;
    inputCached += d.inputCached;
    cacheWrite += d.cacheWrite;
    output += d.output;
    thinking += d.thinking;
    total += d.total;
    calls += d.calls;
    for (const h of d.sessionHashes) hashes.add(h);
  }
  return {
    inputUncached,
    inputCached,
    cacheWrite,
    output,
    thinking,
    total,
    calls,
    sessions: hashes.size,
  };
}

// ---------------------------------------------------------------------------
// 1. Codex forensic parser tests
// ---------------------------------------------------------------------------

describe('parseCodex (synthetic forensic tests)', () => {
  test('deduplicates legacy forked subagents (overlap, compacted pruned delta, depth-2 UUIDv7, clean fork, state_5 edges)', async () => {
    const root = makeTmpDir('tokenheat-codex-');
    try {
      const codexDir = join(root, '.codex');
      const sessionsDir = join(codexDir, 'sessions', '2026', '08', '15');
      const archivedDir = join(codexDir, 'archived_sessions');
      mkdirSync(sessionsDir, { recursive: true });
      mkdirSync(archivedDir, { recursive: true });

      const parentId = '0198a100-0000-7000-8000-000000000001';
      const overlapChildId = '0198a100-0000-7000-8000-000000000002';
      const compactedChildId = '0198a100-0000-7000-8000-000000000003';
      const depth2ChildId = '0198a100-0000-7000-8000-000000000004';
      const cleanForkId = '0198a100-0000-7000-8000-000000000005';
      const edgeOnlyForkId = '0198a100-0000-7000-8000-000000000006';

      // Create state_5.sqlite with threads + thread_spawn_edges
      const db = new DatabaseSync(join(codexDir, 'state_5.sqlite'));
      db.exec(`
        CREATE TABLE threads (id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER, tokens_used INTEGER);
        CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
      `);
      const insThread = db.prepare(
        'INSERT INTO threads (id, created_at, updated_at, tokens_used) VALUES (?, ?, ?, ?)',
      );
      const insEdge = db.prepare(
        'INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id) VALUES (?, ?)',
      );

      const t1000 = Math.floor(Date.parse('2026-08-15T10:00:00Z') / 1000);
      const t1010 = Math.floor(Date.parse('2026-08-15T10:10:00Z') / 1000);
      const t1030 = Math.floor(Date.parse('2026-08-15T10:30:00Z') / 1000);
      insThread.run(parentId, t1000, t1030, 3000);
      insThread.run(overlapChildId, t1010, t1030, 3500);
      insThread.run(compactedChildId, t1010, t1030, 4400);
      insThread.run(depth2ChildId, t1010, t1030, 5000);
      insThread.run(cleanForkId, t1010, t1030, 600);
      insThread.run(edgeOnlyForkId, t1010, t1030, 3200);
      insEdge.run(parentId, overlapChildId);
      insEdge.run(parentId, compactedChildId);
      insEdge.run(overlapChildId, depth2ChildId);
      insEdge.run(parentId, cleanForkId);
      insEdge.run(parentId, edgeOnlyForkId);
      db.close();

      // Parent: 2 calls -> tot=1000 at 10:01Z, tot=3000 at 10:05Z (plus a duplicate snapshot)
      writeJsonl(join(sessionsDir, `rollout-2026-08-15-${parentId}.jsonl`), [
        { type: 'session_meta', timestamp: '2026-08-15T10:00:00.000Z', payload: { id: parentId } },
        {
          type: 'event_msg',
          timestamp: '2026-08-15T10:01:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 800, cached_input_tokens: 600, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 1000 },
              last_token_usage: { input_tokens: 800, cached_input_tokens: 600, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 1000 },
            },
          },
        },
        {
          type: 'event_msg',
          timestamp: '2026-08-15T10:05:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 2500, cached_input_tokens: 2000, output_tokens: 500, reasoning_output_tokens: 150, total_tokens: 3000 },
              last_token_usage: { input_tokens: 1700, cached_input_tokens: 1400, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: 2000 },
            },
          },
        },
        // Duplicate cumulative snapshot (must be ignored)
        {
          type: 'event_msg',
          timestamp: '2026-08-15T10:05:01.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 2500, cached_input_tokens: 2000, output_tokens: 500, reasoning_output_tokens: 150, total_tokens: 3000 },
              last_token_usage: { input_tokens: 1700, cached_input_tokens: 1400, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: 2000 },
            },
          },
        },
      ]);

      // Case A: Legacy overlap child (copies parent's 2 events + adds 1 own call of 500)
      // Also written as .jsonl.zst to verify built-in zstd decompression!
      writeJsonl(
        join(archivedDir, `rollout-2026-08-15-${overlapChildId}.jsonl.zst`),
        [
          {
            type: 'session_meta',
            timestamp: '2026-08-15T10:10:00.000Z',
            payload: { id: overlapChildId, forked_from_id: parentId, timestamp: '2026-08-15T10:10:00.000Z' },
          },
          {
            type: 'event_msg',
            timestamp: '2026-08-15T10:10:00.000Z',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: { input_tokens: 800, cached_input_tokens: 600, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 1000 },
                last_token_usage: { input_tokens: 800, cached_input_tokens: 600, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 1000 },
              },
            },
          },
          {
            type: 'event_msg',
            timestamp: '2026-08-15T10:10:00.000Z',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: { input_tokens: 2500, cached_input_tokens: 2000, output_tokens: 500, reasoning_output_tokens: 150, total_tokens: 3000 },
                last_token_usage: { input_tokens: 1700, cached_input_tokens: 1400, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: 2000 },
              },
            },
          },
          {
            type: 'event_msg',
            timestamp: '2026-08-15T10:10:00.000Z',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: { input_tokens: 2900, cached_input_tokens: 2300, output_tokens: 600, reasoning_output_tokens: 180, total_tokens: 3500 },
                last_token_usage: { input_tokens: 400, cached_input_tokens: 300, output_tokens: 100, reasoning_output_tokens: 30, total_tokens: 500 },
              },
            },
          },
        ],
        { zstd: true },
      );

      // Case B: Compacted depth-1 fork (no overlap on disk; synthetic init + 1 kept call)
      // parent@fork at 10:10Z = [2500, 2000, 500, 150, 3000]
      // synthetic init sits at [3300, 2600, 700, 200, 4000] => pruned delta = [800, 600, 200, 50, 1000]
      // kept call adds [300, 200, 100, 20, 400] => child total = 1400
      writeJsonl(join(sessionsDir, `rollout-2026-08-15-${compactedChildId}.jsonl`), [
        {
          type: 'session_meta',
          timestamp: '2026-08-15T10:10:00.000Z',
          payload: { id: compactedChildId, forked_from_id: parentId, timestamp: '2026-08-15T10:10:00.000Z' },
        },
        {
          type: 'event_msg',
          timestamp: '2026-08-15T10:20:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 3300, cached_input_tokens: 2600, output_tokens: 700, reasoning_output_tokens: 200, total_tokens: 4000 },
              last_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 999 },
            },
          },
        },
        {
          type: 'event_msg',
          timestamp: '2026-08-15T10:25:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 3600, cached_input_tokens: 2800, output_tokens: 800, reasoning_output_tokens: 220, total_tokens: 4400 },
              last_token_usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 400 },
            },
          },
        },
      ]);

      // Case C: Depth-2 fork whose parent (overlapChildId) had rewritten single timestamp!
      // Turn 1 has UUIDv7 before fork (10:02Z -> skipped); Turn 2 has UUIDv7 on next day (2026-08-16T09:00Z -> kept = 700)!
      const preForkTurnId = makeUuidV7(Date.parse('2026-08-15T10:02:00.000Z'), '11111111111111111111');
      const ownTurnId = makeUuidV7(Date.parse('2026-08-16T09:00:00.000Z'), '22222222222222222222');
      assert.equal(uuidv7ToMs(ownTurnId), Date.parse('2026-08-16T09:00:00.000Z'));

      writeJsonl(join(sessionsDir, `rollout-2026-08-15-${depth2ChildId}.jsonl`), [
        {
          type: 'session_meta',
          timestamp: '2026-08-15T10:15:00.000Z',
          payload: { id: depth2ChildId, forked_from_id: overlapChildId, timestamp: '2026-08-15T10:15:00.000Z' },
        },
        { type: 'turn_context', timestamp: '2026-08-15T10:15:00.000Z', payload: { turn_id: preForkTurnId } },
        {
          type: 'event_msg',
          timestamp: '2026-08-15T10:15:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 3900, cached_input_tokens: 3000, output_tokens: 400, reasoning_output_tokens: 0, total_tokens: 4300 },
              last_token_usage: { input_tokens: 900, cached_input_tokens: 700, output_tokens: 100, reasoning_output_tokens: 0, total_tokens: 1000 },
            },
          },
        },
        { type: 'turn_context', timestamp: '2026-08-15T10:15:00.000Z', payload: { turn_id: ownTurnId } },
        {
          type: 'event_msg',
          timestamp: '2026-08-15T10:15:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 4500, cached_input_tokens: 3500, output_tokens: 500, reasoning_output_tokens: 40, total_tokens: 5000 },
              last_token_usage: { input_tokens: 600, cached_input_tokens: 500, output_tokens: 100, reasoning_output_tokens: 40, total_tokens: 700 },
            },
          },
        },
      ]);

      // Case D: Clean newer fork starting at baseline 0 -> own total = 600
      writeJsonl(join(sessionsDir, `rollout-2026-08-15-${cleanForkId}.jsonl`), [
        {
          type: 'session_meta',
          timestamp: '2026-08-15T10:20:00.000Z',
          payload: { id: cleanForkId, forked_from_id: parentId, timestamp: '2026-08-15T10:20:00.000Z' },
        },
        {
          type: 'event_msg',
          timestamp: '2026-08-15T10:21:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 25, total_tokens: 600 },
              last_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 25, total_tokens: 600 },
            },
          },
        },
      ]);

      // Case E: Fork without session_meta.forked_from_id (resolved via state_5.sqlite thread_spawn_edges!)
      // Copies parent's 3000 snapshot + adds 1 own call of 200
      writeJsonl(join(sessionsDir, `rollout-2026-08-15-${edgeOnlyForkId}.jsonl`), [
        { type: 'session_meta', timestamp: '2026-08-15T10:12:00.000Z', payload: { id: edgeOnlyForkId } },
        {
          type: 'event_msg',
          timestamp: '2026-08-15T10:12:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 2500, cached_input_tokens: 2000, output_tokens: 500, reasoning_output_tokens: 150, total_tokens: 3000 },
              last_token_usage: { input_tokens: 1700, cached_input_tokens: 1400, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: 2000 },
            },
          },
        },
        {
          type: 'event_msg',
          timestamp: '2026-08-15T10:13:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 2650, cached_input_tokens: 2100, output_tokens: 550, reasoning_output_tokens: 160, total_tokens: 3200 },
              last_token_usage: { input_tokens: 150, cached_input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 200 },
            },
          },
        },
      ]);

      const days = await parseCodex({
        homeDir: root,
        includePi: false,
        salt: 'codex-salt',
        timezone: 'UTC',
      });

      // Expected totals (naive sqlite sum was 19,700!):
      // 2026-08-15: parent(3000) + overlap(500) + compacted(1000 pruned + 400 kept = 1400) + clean(600) + edgeOnly(200) = 5700
      // 2026-08-16: depth2(700) via UUIDv7 turn timestamp recovery!
      assert.equal(days['2026-08-15'].total, 5700);
      assert.equal(days['2026-08-15'].calls, 6); // 2 parent + 1 overlap + 1 compacted kept + 1 clean + 1 edgeOnly
      assert.equal(days['2026-08-16'].total, 700);
      assert.equal(days['2026-08-16'].calls, 1);

      const totals = sumProviderDays(days);
      assert.equal(totals.total, 6400);
      assert.equal(totals.inputUncached + totals.inputCached + totals.output, 6400);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('recovers resume counter-reset segments, unmatched token_usage_record compactions, and additive Pi Codex OAuth', async () => {
    const root = makeTmpDir('tokenheat-codex-reset-');
    try {
      const sessionsDir = join(root, '.codex', 'sessions');
      const piDir = join(root, '.pi', 'agent', 'sessions', '--workspace--');
      mkdirSync(sessionsDir, { recursive: true });
      mkdirSync(piDir, { recursive: true });

      const sid = '0198a200-0000-7000-8000-000000000010';
      writeJsonl(join(sessionsDir, `rollout-2026-08-20-${sid}.jsonl`), [
        { type: 'session_meta', timestamp: '2026-08-20T08:00:00.000Z', payload: { id: sid } },
        // Pre-reset segment: 1000 + 1500 = 2500
        {
          type: 'event_msg',
          timestamp: '2026-08-20T08:01:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 800, cached_input_tokens: 500, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 1000 },
              last_token_usage: { input_tokens: 800, cached_input_tokens: 500, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 1000 },
            },
          },
        },
        {
          type: 'event_msg',
          timestamp: '2026-08-20T08:05:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 2000, cached_input_tokens: 1400, output_tokens: 500, reasoning_output_tokens: 120, total_tokens: 2500 },
              last_token_usage: { input_tokens: 1200, cached_input_tokens: 900, output_tokens: 300, reasoning_output_tokens: 70, total_tokens: 1500 },
            },
          },
        },
        // Matched token_usage_record (followed immediately by token_count with same total=600) -> NOT double counted
        {
          type: 'token_usage_record',
          timestamp: '2026-08-20T12:00:00.000Z',
          payload: {
            response_id: 'resp_matched_1',
            usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 600 },
          },
        },
        // Resume counter reset! total_token_usage drops from 2500 back to 600
        {
          type: 'event_msg',
          timestamp: '2026-08-20T12:00:01.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 600 },
              last_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 600 },
            },
          },
        },
        // Unmatched compaction token_usage_record -> MUST be captured!
        {
          type: 'token_usage_record',
          timestamp: '2026-08-20T12:05:00.000Z',
          payload: {
            response_id: 'resp_compaction_1',
            usage: { input_tokens: 400, cached_input_tokens: 300, output_tokens: 100, reasoning_output_tokens: 10, total_tokens: 500 },
          },
        },
        { type: 'compacted', timestamp: '2026-08-20T12:05:01.000Z', payload: {} },
      ]);

      // Pi session: 1 valid openai-codex call (900), 1 duplicate responseId, 1 non-codex anthropic call (excluded)
      writeJsonl(join(piDir, '2026-08-20-session.jsonl'), [
        {
          type: 'message',
          timestamp: '2026-08-20T14:00:00.000Z',
          message: {
            role: 'assistant',
            provider: 'openai-codex',
            api: 'openai-codex-responses',
            responseId: 'pi_resp_1',
            usage: { input: 200, cacheRead: 600, cacheWrite: 0, output: 100, reasoning: 30, totalTokens: 900 },
          },
        },
        {
          type: 'message',
          timestamp: '2026-08-20T14:00:01.000Z',
          message: {
            role: 'assistant',
            provider: 'openai-codex',
            api: 'openai-codex-responses',
            responseId: 'pi_resp_1',
            usage: { input: 200, cacheRead: 600, cacheWrite: 0, output: 100, reasoning: 30, totalTokens: 900 },
          },
        },
        {
          type: 'message',
          timestamp: '2026-08-20T14:05:00.000Z',
          message: {
            role: 'assistant',
            provider: 'anthropic',
            api: 'anthropic-messages',
            responseId: 'pi_claude_1',
            usage: { input: 500, cacheRead: 1000, output: 200, totalTokens: 1700 },
          },
        },
      ]);

      const nativeOnly = await parseCodex({ homeDir: root, includePi: false, timezone: 'UTC' });
      // 1000 + 1500 (pre-reset) + 600 (post-reset) + 500 (unmatched compaction) = 3600
      assert.equal(nativeOnly['2026-08-20'].total, 3600);
      assert.equal(nativeOnly['2026-08-20'].calls, 4);

      const withPi = await parseCodex({ homeDir: root, includePi: true, timezone: 'UTC' });
      // 3600 + 900 = 4500
      assert.equal(withPi['2026-08-20'].total, 4500);
      assert.equal(withPi['2026-08-20'].calls, 5);
      assert.equal(withPi['2026-08-20'].sessions, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Claude forensic parser tests
// ---------------------------------------------------------------------------

describe('Codex logs too big to read in one go', () => {
  const total = (n) => ({ input_tokens: n, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: n });
  const at = (minute) => `2026-12-16T10:${String(minute).padStart(2, '0')}:00.000Z`;
  const call = (minute, sum, last) => ({
    timestamp: at(minute),
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: total(sum), last_token_usage: total(last) } },
  });
  const makeLog = (root, objects) => {
    const dir = join(root, '.codex', 'sessions', '2026', '12', '16');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `rollout-2026-12-16T10-00-00-${makeUuidV7(Date.parse(at(0)))}.jsonl.zst`);
    writeJsonl(file, objects, { zstd: true });
    return file;
  };
  // Random text does not compress, so this alone is over the 16 MB limit.
  const filler = { timestamp: at(1), type: 'response_item', payload: { text: randomBytes(9 * 1024 * 1024).toString('hex') } };
  const meta = { timestamp: at(0), type: 'session_meta', payload: { timestamp: at(0) } };

  test('counts every call in a big log', async () => {
    const root = makeTmpDir('tokenheat-big-');
    try {
      const file = makeLog(root, [meta, call(1, 100, 100), filler, filler, call(2, 350, 250)]);
      assert.ok(statSync(file).size > 16 * 1024 * 1024);
      const days = await parseCodex({ homeDir: root, timezone: 'UTC' });
      assert.equal(days['2026-12-16'].total, 350);
      assert.equal(days['2026-12-16'].calls, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('keeps what it can read from a log that was cut off', async () => {
    const root = makeTmpDir('tokenheat-cut-');
    try {
      const file = makeLog(root, [meta, call(1, 100, 100), filler, call(2, 350, 250)]);
      truncateSync(file, Math.floor(statSync(file).size / 2));
      const days = await parseCodex({ homeDir: root, timezone: 'UTC' });
      assert.equal(days['2026-12-16'].total, 100);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('parseClaude (synthetic forensic tests)', () => {
  test('deduplicates streaming chunks keeping max output, excludes <synthetic> and audit.jsonl, includes Cowork', () => {
    const root = makeTmpDir('tokenheat-claude-');
    try {
      const projDir = join(root, '.claude', 'projects', 'demo-workspace');
      const coworkDir = join(
        root,
        'Library',
        'Application Support',
        'Claude',
        'local-agent-mode-sessions',
        'acct-1',
        'sess-1',
      );
      mkdirSync(projDir, { recursive: true });
      mkdirSync(coworkDir, { recursive: true });

      // Claude Code transcript with 3 streaming chunks for the same (msg_1, req_1) + 1 <synthetic> row
      writeJsonl(join(projDir, 'sess-cc-1.jsonl'), [
        {
          type: 'assistant',
          sessionId: 'sess-cc-1',
          requestId: 'req_1',
          timestamp: '2026-12-01T10:00:00.000Z',
          message: {
            id: 'msg_1',
            model: 'claude-opus-4-6',
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 5000,
              cache_creation_input_tokens: 400,
              output_tokens: 10,
              output_tokens_details: { thinking_tokens: 5 },
            },
          },
        },
        {
          type: 'assistant',
          sessionId: 'sess-cc-1',
          requestId: 'req_1',
          timestamp: '2026-12-01T10:00:01.000Z',
          message: {
            id: 'msg_1',
            model: 'claude-opus-4-6',
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 5000,
              cache_creation_input_tokens: 400,
              output_tokens: 150,
              output_tokens_details: { thinking_tokens: 90 },
            },
          },
        },
        // Out-of-order lower streaming chunk must NOT downgrade max output
        {
          type: 'assistant',
          sessionId: 'sess-cc-1',
          requestId: 'req_1',
          timestamp: '2026-12-01T10:00:02.000Z',
          message: {
            id: 'msg_1',
            model: 'claude-opus-4-6',
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 5000,
              cache_creation_input_tokens: 400,
              output_tokens: 40,
              output_tokens_details: { thinking_tokens: 15 },
            },
          },
        },
        // Synthetic placeholder must be excluded
        {
          type: 'assistant',
          sessionId: 'sess-cc-1',
          requestId: 'req_synth',
          timestamp: '2026-12-01T10:01:00.000Z',
          message: {
            id: 'msg_synth',
            model: '<synthetic>',
            usage: {
              input_tokens: 99999,
              cache_read_input_tokens: 99999,
              cache_creation_input_tokens: 99999,
              output_tokens: 99999,
            },
          },
        },
      ]);

      // Cowork transcript (additive) + cross-file duplicate of (msg_1, req_1)
      writeJsonl(join(coworkDir, 'cowork-transcript.jsonl'), [
        {
          type: 'assistant',
          sessionId: 'sess-cc-1',
          requestId: 'req_1',
          timestamp: '2026-12-01T10:00:01.000Z',
          message: {
            id: 'msg_1',
            model: 'claude-opus-4-6',
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 5000,
              cache_creation_input_tokens: 400,
              output_tokens: 150,
              output_tokens_details: { thinking_tokens: 90 },
            },
          },
        },
        {
          type: 'assistant',
          sessionId: 'sess-cowork-1',
          requestId: 'req_cw_1',
          timestamp: '2026-12-01T11:00:00.000Z',
          message: {
            id: 'msg_cw_1',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 50,
              cache_read_input_tokens: 2000,
              cache_creation_input_tokens: 200,
              output_tokens: 80,
              output_tokens_details: { thinking_tokens: 30 },
            },
          },
        },
      ]);

      // Cowork audit.jsonl MUST be ignored
      writeJsonl(join(coworkDir, 'audit.jsonl'), [
        {
          type: 'assistant',
          sessionId: 'sess-cowork-1',
          requestId: 'req_audit_should_ignore',
          timestamp: '2026-12-01T11:05:00.000Z',
          message: {
            id: 'msg_audit_ignore',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 777777,
              cache_read_input_tokens: 777777,
              cache_creation_input_tokens: 0,
              output_tokens: 777777,
            },
          },
        },
      ]);

      const days = parseClaude({
        homeDir: root,
        coworkDirs: [join(root, 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions')],
        salt: 'claude-salt',
        timezone: 'UTC',
      });

      const d = days['2026-12-01'];
      assert.ok(d);
      assert.equal(d.calls, 2);
      assert.equal(d.sessions, 2);
      assert.equal(d.inputUncached, 150);
      assert.equal(d.inputCached, 7000);
      assert.equal(d.cacheWrite, 600);
      assert.equal(d.output, 230);
      assert.equal(d.thinking, 120);
      assert.equal(d.total, 150 + 7000 + 600 + 230);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Antigravity protobuf wire reader & SQLite forensic tests
// ---------------------------------------------------------------------------

describe('Antigravity run from T3 Code', () => {
  test('finds its separate profiles and counts a copied conversation once, from the newest copy', () => {
    const root = makeTmpDir('tokenheat-agy-t3-');
    const profile = (app, id) =>
      join(root, app, 'userdata', 'providers', 'antigravity', id, 'antigravity-acp', 'conversations');
    const conversation = (dir, output, writtenAt) => {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'same-conversation.db');
      const db = new DatabaseSync(file);
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)');
      const when = pbTimestamp(Math.floor(Date.parse('2026-12-16T12:00:00Z') / 1000));
      db.prepare('INSERT INTO steps VALUES (0, ?)').run(
        concatBytes([pbBytes(1, when), pbBytes(9, pbTokenUsage({ output, responseId: 'r1' }))]),
      );
      db.close();
      utimesSync(file, new Date(writtenAt), new Date(writtenAt));
    };
    try {
      conversation(profile('.t3', 'aaa'), 100, '2026-12-16');
      conversation(profile('.t3fork', 'aaa'), 700, '2026-12-17');
      assert.ok(antigravityConversationDirs(root).includes(profile('.t3', 'aaa')));
      const days = parseAntigravity({ homeDir: root, timezone: 'UTC' });
      assert.equal(days['2026-12-16'].total, 700);
      assert.equal(days['2026-12-16'].calls, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('parseAntigravity (protobuf wire decoding & SQLite merge)', () => {
  test('decodes protobuf varints (>32-bit safe), timestamps, TokenUsage, gen_metadata, and steps.metadata', () => {
    const unixSec = 1797600000; // > 2^30
    const largeVal = 5_000_000_000; // > 2^32 (would overflow 32-bit JS shifts!)
    const encodedBig = encodeVarint(largeVal);
    const [decodedBig, nextOffset] = decodeVarint(encodedBig, 0);
    assert.equal(decodedBig, largeVal);
    assert.equal(nextOffset, encodedBig.length);

    const usageBytes = pbTokenUsage({
      inputUncached: 1200,
      output: 350,
      cacheWrite: 100,
      inputCached: 9000,
      thinking: 180,
      responseId: 'resp_proto_1',
    });
    const parsedUsage = parseTokenUsage(usageBytes);
    assert.deepEqual(parsedUsage, {
      inputUncached: 1200,
      output: 350,
      cacheWrite: 100,
      inputCached: 9000,
      thinking: 180,
      responseId: 'resp_proto_1',
    });

    const genInner = concatBytes([pbVarint(3, 42), pbBytes(4, usageBytes), pbString(21, 'Model')]);
    const packedStepIndices = concatBytes([encodeVarint(3), encodeVarint(7)]);
    const genRow = concatBytes([pbBytes(1, genInner), pbBytes(2, packedStepIndices)]);
    const parsedGen = parseGenMetadataRow(genRow);
    assert.deepEqual(parsedGen.stepIndices, [3, 7]);
    assert.equal(parsedGen.usage?.responseId, 'resp_proto_1');
    assert.equal(parsedGen.usage?.inputCached, 9000);

    const stepMeta = concatBytes([
      pbBytes(1, pbTimestamp(unixSec, 500_000_000)),
      pbBytes(9, usageBytes),
    ]);
    const parsedStep = parseStepMetadata(stepMeta);
    assert.equal(parsedStep.createdAtMs, unixSec * 1000 + 500);
    assert.equal(parsedStep.usage?.thinking, 180);
    assert.ok(parseProtoFields(stepMeta).length === 2);
  });

  test('merges gen_metadata + steps.metadata on response_id without double counting and captures CHECKPOINT compactions', () => {
    const root = makeTmpDir('tokenheat-agy-');
    try {
      const appConvDir = join(root, '.gemini', 'antigravity', 'conversations');
      const cliConvDir = join(root, '.gemini', 'antigravity-cli', 'conversations');
      mkdirSync(appConvDir, { recursive: true });
      mkdirSync(cliConvDir, { recursive: true });

      const appDbPath = join(appConvDir, 'conv-app-1.db');
      const db = new DatabaseSync(appDbPath);
      db.exec(`
        CREATE TABLE trajectory_metadata_blob (data BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `);

      const day1Sec = Math.floor(Date.parse('2026-12-16T12:00:00Z') / 1000);
      const day2Sec = Math.floor(Date.parse('2026-12-17T14:00:00Z') / 1000);

      // trajectory_metadata_blob fallback created_at
      db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(
        pbBytes(2, pbTimestamp(day1Sec)),
      );

      // Call 1 (resp_shared): present in BOTH gen_metadata AND steps.metadata.f9 -> must count ONCE on day 1!
      const u1 = pbTokenUsage({
        inputUncached: 1000,
        inputCached: 8000,
        output: 400,
        thinking: 250,
        responseId: 'resp_shared',
      });
      const gen1 = concatBytes([pbBytes(1, pbBytes(4, u1)), pbBytes(2, encodeVarint(1))]);
      const step1 = concatBytes([pbBytes(1, pbTimestamp(day1Sec)), pbBytes(9, u1)]);
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, gen1);
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
        1,
        15,
        3,
        step1,
      );

      // Call 2 (resp_ckpt): CHECKPOINT compaction present ONLY in steps.metadata.f9 on day 2 -> MUST be captured!
      const uCkpt = pbTokenUsage({
        inputUncached: 2000,
        inputCached: 15000,
        output: 300,
        thinking: 100,
        responseId: 'resp_ckpt',
      });
      const stepCkpt = concatBytes([pbBytes(1, pbTimestamp(day2Sec)), pbBytes(9, uCkpt)]);
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
        2,
        23,
        3,
        stepCkpt,
      );

      // Call 3 (resp_step_ref): present only in gen_metadata, timestamp resolved via step_indices=[3] on day 2!
      const u3 = pbTokenUsage({
        inputUncached: 500,
        inputCached: 4500,
        cacheWrite: 100,
        output: 200,
        thinking: 50,
        responseId: 'resp_step_ref',
      });
      const gen3 = concatBytes([pbBytes(1, pbBytes(4, u3)), pbBytes(2, encodeVarint(3))]);
      const step3 = pbBytes(1, pbTimestamp(day2Sec + 60));
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, gen3);
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
        3,
        15,
        3,
        step3,
      );
      db.close();

      // CLI conversation DB (additive on day 2)
      const cliDbPath = join(cliConvDir, 'conv-cli-1.db');
      const cdb = new DatabaseSync(cliDbPath);
      cdb.exec(`
        CREATE TABLE trajectory_metadata_blob (data BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `);
      const uCli = pbTokenUsage({
        inputUncached: 300,
        inputCached: 700,
        output: 100,
        thinking: 40,
        responseId: 'resp_cli_1',
      });
      cdb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
        0,
        concatBytes([pbBytes(1, pbBytes(4, uCli)), pbBytes(2, encodeVarint(0))]),
      );
      cdb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
        0,
        15,
        3,
        pbBytes(1, pbTimestamp(day2Sec + 120)),
      );
      cdb.close();

      const days = parseAntigravity({ homeDir: root, salt: 'agy-salt', timezone: 'UTC' });
      assert.equal(days['2026-12-16'].calls, 1);
      assert.equal(days['2026-12-16'].inputUncached, 1000);
      assert.equal(days['2026-12-16'].inputCached, 8000);
      assert.equal(days['2026-12-16'].output, 400);
      assert.equal(days['2026-12-16'].thinking, 250);
      assert.equal(days['2026-12-16'].total, 9400);

      assert.equal(days['2026-12-17'].calls, 3); // checkpoint + step_ref + cli
      assert.equal(days['2026-12-17'].sessions, 2); // conv-app-1 + conv-cli-1
      assert.equal(days['2026-12-17'].inputUncached, 2000 + 500 + 300);
      assert.equal(days['2026-12-17'].inputCached, 15000 + 4500 + 700);
      assert.equal(days['2026-12-17'].cacheWrite, 100);
      assert.equal(days['2026-12-17'].output, 300 + 200 + 100);
      assert.equal(days['2026-12-17'].thinking, 100 + 50 + 40);
      assert.equal(days['2026-12-17'].total, 17300 + 5300 + 1100);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Privacy & schema contract tests (`scanAllLocal`)
// ---------------------------------------------------------------------------

describe('scanAllLocal (zero PII & canonical MachineShard)', () => {
  test('emits strictly validated, zero-PII MachineShard with 8-char salted session hashes', async () => {
    const root = makeTmpDir('tokenheat-privacy-');
    try {
      const codexSess = join(root, '.codex', 'sessions');
      const claudeProj = join(root, '.claude', 'projects', '-Users-alice-code-secret-corp');
      mkdirSync(codexSess, { recursive: true });
      mkdirSync(claudeProj, { recursive: true });

      const rawCodexSid = '0198b000-1111-7000-8000-abcdef012345';
      const rawClaudeSid = 'secret-claude-session-uuid-9999';

      writeJsonl(join(codexSess, `rollout-2026-12-10-${rawCodexSid}.jsonl`), [
        {
          type: 'session_meta',
          timestamp: '2026-12-10T09:00:00.000Z',
          payload: {
            id: rawCodexSid,
            cwd: '/Users/alice/code/secret-corp',
            prompt: 'Fix billing key sk-secret1234567890abcdef for alice@secret.example',
          },
        },
        {
          type: 'event_msg',
          timestamp: '2026-12-10T09:01:00.000Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 1100 },
              last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 1100 },
            },
          },
        },
      ]);

      writeJsonl(join(claudeProj, `${rawClaudeSid}.jsonl`), [
        {
          type: 'assistant',
          sessionId: rawClaudeSid,
          requestId: 'req_priv_1',
          cwd: '/Users/alice/code/secret-corp',
          timestamp: '2026-12-10T10:00:00.000Z',
          message: {
            id: 'msg_priv_1',
            model: 'claude-opus-4-6',
            content: [{ type: 'text', text: 'Invoice $999.00 sent to alice@secret.example' }],
            usage: {
              input_tokens: 50,
              cache_read_input_tokens: 2000,
              cache_creation_input_tokens: 100,
              output_tokens: 200,
              output_tokens_details: { thinking_tokens: 50 },
            },
          },
        },
      ]);

      const shardA = await scanAllLocal({
        homeDir: root,
        coworkDirs: [],
        antigravityDirs: [],
        salt: 'salt-alpha',
        timezone: 'UTC',
        machineSeed: 'test-workstation-seed',
      });
      const shardB = await scanAllLocal({
        homeDir: root,
        coworkDirs: [],
        antigravityDirs: [],
        salt: 'salt-beta',
        timezone: 'UTC',
        machineSeed: 'test-workstation-seed',
      });

      assert.equal(validateMachineShard(shardA).ok, true);
      assert.equal(auditPrivacy(shardA).ok, true);
      assert.notEqual(shardA.machineId, shardB.machineId);

      // Verify salted 8-char hex hashes match schema.hashSessionId
      assert.deepEqual(shardA.days['2026-12-10'].codex.sessionHashes, [
        hashSessionId(rawCodexSid, 'salt-alpha'),
      ]);
      assert.deepEqual(shardA.days['2026-12-10'].claude.sessionHashes, [
        hashSessionId(rawClaudeSid, 'salt-alpha'),
      ]);
      assert.notDeepEqual(
        shardA.days['2026-12-10'].codex.sessionHashes,
        shardB.days['2026-12-10'].codex.sessionHashes,
      );

      // Raw JSON serialization must leak ZERO PII, paths, prompts, emails, secrets, or raw session IDs
      const json = JSON.stringify(shardA);
      for (const forbidden of [
        'alice',
        'secret-corp',
        'sk-secret',
        'Invoice',
        '$999',
        rawCodexSid,
        rawClaudeSid,
        '/Users/',
        'test-workstation-seed',
      ]) {
        assert.equal(json.includes(forbidden), false, `Leaked forbidden string: ${forbidden}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('returns a valid empty MachineShard cleanly when no local telemetry directories exist', async () => {
    const emptyHome = makeTmpDir('tokenheat-empty-');
    try {
      const shard = await scanAllLocal({
        homeDir: emptyHome,
        coworkDirs: [],
        antigravityDirs: [],
        salt: 'ci-empty',
        timezone: 'UTC',
      });
      assert.equal(validateMachineShard(shard).ok, true);
      assert.equal(auditPrivacy(shard).ok, true);
      assert.deepEqual(shard.days, {});
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Live local telemetry verification (skipped automatically in clean CI)
// ---------------------------------------------------------------------------

describe('scanAllLocal (live local verification when logs are present)', () => {
  const home = homedir();
  const hasCodex = existsSync(join(home, '.codex', 'state_5.sqlite'));
  const hasClaude = existsSync(join(home, '.claude', 'projects'));
  const hasAntigravity = existsSync(join(home, '.gemini', 'antigravity', 'conversations'));

  test(
    'scans live local logs cleanly with zero PII and matches forensic baselines on full workstation',
    { skip: !(hasCodex && hasClaude && hasAntigravity) },
    async () => {
      const shard = await scanAllLocal({
        salt: 'live-test-salt',
        timezone: 'Europe/Helsinki',
      });

      const validation = validateMachineShard(shard);
      assert.equal(validation.ok, true, `Validation errors: ${validation.errors.join('; ')}`);

      const privacy = auditPrivacy(shard);
      assert.equal(privacy.ok, true, `Privacy violations: ${privacy.violations.join('; ')}`);

      // No fixed totals here: they grow every day, and Claude Code deletes logs after 30 days.
      const ledger = mergeShards([shard]);
      assert.ok(ledger.totals.totalTokens > 0);
    },
  );
});
