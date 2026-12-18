import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import {
  PARSER_VERSION,
  PROVIDERS,
  SCHEMA_VERSION,
  auditPrivacy,
  computeMachineId,
  createEmptyProviderDay,
  hashSessionId,
  isValidDateString,
  isValidMachineId,
  isValidSessionHash,
  sanitizeMachineShard,
  sanitizeProviderDay,
  serializeLedger,
  serializeShard,
  validateMachineShard,
  validateMergedLedger,
} from '../src/schema.mjs';
import {
  computeCacheHitRatePct,
  computeStreaks,
  loadShardsFromDir,
  mergeMonotonic,
  mergeShards,
} from '../src/merge.mjs';

function makeProviderDay(overrides = {}) {
  const base = {
    inputUncached: 1_000,
    inputCached: 9_000,
    cacheWrite: 0,
    output: 500,
    thinking: 200,
    calls: 10,
    sessions: 1,
    sessionHashes: ['a1b2c3d4'],
    ...overrides,
  };
  const computedTotal =
    base.inputUncached + base.inputCached + base.cacheWrite + base.output;
  return {
    ...base,
    total: overrides.total ?? computedTotal,
  };
}

function makeShard(machineId, days, overrides = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    parserVersion: PARSER_VERSION,
    machineId,
    sourceKind: 'local',
    timezone: 'UTC',
    updatedAt: '2026-12-18T12:00:00.000Z',
    days,
    ...overrides,
  };
}

describe('schema privacy allowlist & validation', () => {
  test('hashSessionId and computeMachineId produce canonical irreversible IDs', () => {
    const h1 = hashSessionId('session-secret-uuid-123', 'my-salt');
    const h2 = hashSessionId('session-secret-uuid-123', 'my-salt');
    const h3 = hashSessionId('session-secret-uuid-123', 'other-salt');
    assert.equal(h1, h2);
    assert.notEqual(h1, h3);
    assert.equal(isValidSessionHash(h1), true);
    assert.match(h1, /^[0-9a-f]{8}$/);

    const m1 = computeMachineId('Mac14,12-serial-seed', 'my-salt');
    const m2 = computeMachineId('Mac14,12-serial-seed', 'my-salt');
    const m3 = computeMachineId('Mac16,1-serial-seed', 'my-salt');
    assert.equal(m1, m2);
    assert.notEqual(m1, m3);
    assert.equal(isValidMachineId(m1), true);
    assert.match(m1, /^m_[0-9a-f]{10}$/);
  });

  test('sanitizeProviderDay strictly strips PII/disallowed fields and invalid hashes', () => {
    const dirty = {
      inputUncached: 200,
      inputCached: 1800,
      cacheWrite: 100,
      output: 400,
      thinking: 150,
      calls: 12,
      sessions: 1,
      sessionHashes: [
        'deadbeef',
        '00112233',
        'deadbeef', // duplicate
        '/Users/alice/secret-repo/session.jsonl',
        'ABCDEF12', // uppercase rejected
        'not-a-hash',
      ],
      // Disallowed / PII fields that MUST be stripped:
      cwd: '/Users/alice/code/private-repo',
      repo: 'private-company/secret-app',
      prompt: 'Fix billing key sk-proj-1234567890abcdef',
      costUsd: 42.5,
      hostname: 'alices-macbook.local',
      model: 'gpt-5-secret',
    };

    const clean = sanitizeProviderDay(dirty);
    assert.deepEqual(Object.keys(clean).sort(), [
      'cacheWrite',
      'calls',
      'inputCached',
      'inputUncached',
      'output',
      'sessionHashes',
      'sessions',
      'thinking',
      'total',
    ]);
    // thinking is a subset of output, so total = 200 + 1800 + 100 + 400 = 2500 (NOT + 150)
    assert.equal(clean.total, 2500);
    assert.deepEqual(clean.sessionHashes, ['00112233', 'deadbeef']);
    assert.equal(clean.sessions, 2); // bumped to match unique sessionHashes length
    assert.equal(auditPrivacy(clean).ok, true);
  });

  test('sanitizeMachineShard strips unknown root/date/provider keys and enforces fail-closed machineId', () => {
    const dirtyShard = {
      schemaVersion: 1,
      parserVersion: '0.1.0',
      machineId: 'm_0123456789',
      sourceKind: 'local',
      timezone: 'Europe/Helsinki',
      updatedAt: '2026-12-18T14:00:00Z',
      hostname: 'dev-workstation.local',
      username: 'alice',
      homeDir: '/Users/alice',
      days: {
        '2026-12-18': {
          codex: {
            ...makeProviderDay({ sessionHashes: ['abcdef01'] }),
            repo: 'secret-corp',
            invoice: '$99.00',
          },
          cursor: makeProviderDay(), // unknown provider stripped
        },
        '2026-02-30': { codex: makeProviderDay() }, // invalid Gregorian date stripped
        '2026-12-10': { claude: createEmptyProviderDay() }, // all-zero day stripped
        '2026-12-15': { antigravity: makeProviderDay({ sessionHashes: ['11223344'] }) },
      },
    };

    const clean = sanitizeMachineShard(dirtyShard);
    assert.deepEqual(Object.keys(clean.days), ['2026-12-15', '2026-12-18']); // sorted chronologically
    assert.equal('hostname' in clean, false);
    assert.equal('username' in clean, false);
    assert.equal('cursor' in clean.days['2026-12-18'], false);
    assert.equal('repo' in clean.days['2026-12-18'].codex, false);
    assert.equal(validateMachineShard(clean).ok, true);

    // Fail-closed on hostname used as machineId
    assert.throws(
      () => sanitizeMachineShard({ ...dirtyShard, machineId: 'dev-mac.local' }),
      /Invalid machineId/,
    );
  });

  test('validateMachineShard and auditPrivacy detect disallowed fields and PII values', () => {
    const valid = makeShard('m_abcdef0123', {
      '2026-12-18': { codex: makeProviderDay() },
    });
    assert.equal(validateMachineShard(valid).ok, true);

    const withExtra = { ...valid, hostname: 'secret.local' };
    const extraCheck = validateMachineShard(withExtra);
    assert.equal(extraCheck.ok, false);
    assert.ok(extraCheck.errors.some((e) => e.includes('disallowed key')));
    assert.ok(extraCheck.errors.some((e) => e.includes('privacy:')));

    const piiAudit = auditPrivacy({
      a: '/Users/alice/code/secret',
      b: 'alice@example.com',
      c: 'sk-ant-api03-1234567890abcdef',
      d: '192.0.2.42',
      e: 'workstation.tail0000.ts.net',
      f: 'Total billed $128.50',
      cwd: '/tmp/foo',
    });
    assert.equal(piiAudit.ok, false);
    assert.ok(piiAudit.violations.length >= 7);
  });

  test('date validation rejects impossible Gregorian dates and accepts leap day', () => {
    assert.equal(isValidDateString('2026-12-18'), true);
    assert.equal(isValidDateString('2028-02-29'), true);
    assert.equal(isValidDateString('2026-02-29'), false);
    assert.equal(isValidDateString('2026-04-31'), false);
    assert.equal(isValidDateString('2026-13-01'), false);
  });

  test('serializeShard produces deterministic validated JSON', () => {
    const shard = makeShard('m_1122334455', {
      '2026-12-18': { codex: makeProviderDay({ sessionHashes: ['bbbb2222', 'aaaa1111'] }) },
      '2026-12-10': { claude: makeProviderDay({ sessionHashes: ['cccc3333'] }) },
    });
    const json = serializeShard(shard);
    assert.ok(json.endsWith('\n'));
    const parsed = JSON.parse(json);
    assert.deepEqual(Object.keys(parsed.days), ['2026-12-10', '2026-12-18']);
    assert.deepEqual(parsed.days['2026-12-18'].codex.sessionHashes, ['aaaa1111', 'bbbb2222']);
    assert.equal(validateMachineShard(parsed).ok, true);
  });
});

describe('mergeMonotonic history preservation', () => {
  test('preserves historical days purged by Claude 30-day cleanup while adding new days', () => {
    const existing = makeShard(
      'm_aaaa111111',
      {
        '2026-11-01': {
          claude: makeProviderDay({
            inputUncached: 500,
            inputCached: 50_000,
            cacheWrite: 2_000,
            output: 1_500,
            thinking: 700,
            calls: 40,
            sessions: 2,
            sessionHashes: ['11111111', '22222222'],
          }),
        },
        '2026-12-17': {
          codex: makeProviderDay({
            inputUncached: 1_000,
            inputCached: 10_000,
            output: 500,
            calls: 15,
            sessions: 1,
            sessionHashes: ['33333333'],
          }),
        },
      },
      { updatedAt: '2026-12-17T23:00:00.000Z' },
    );

    // Next day scan: 2026-11-01 was purged from disk; 2026-12-17 unchanged; 2026-12-18 added.
    const fresh = makeShard(
      'm_aaaa111111',
      {
        '2026-12-17': {
          codex: makeProviderDay({
            inputUncached: 1_000,
            inputCached: 10_000,
            output: 500,
            calls: 15,
            sessions: 1,
            sessionHashes: ['33333333'],
          }),
        },
        '2026-12-18': {
          antigravity: makeProviderDay({
            inputUncached: 3_000,
            inputCached: 27_000,
            output: 1_000,
            calls: 25,
            sessions: 1,
            sessionHashes: ['44444444'],
          }),
        },
      },
      { updatedAt: '2026-12-18T14:00:00.000Z' },
    );

    const merged = mergeMonotonic(existing, fresh);
    assert.deepEqual(Object.keys(merged.days), ['2026-11-01', '2026-12-17', '2026-12-18']);
    assert.equal(merged.days['2026-11-01'].claude.total, 54_000);
    assert.deepEqual(merged.days['2026-11-01'].claude.sessionHashes, ['11111111', '22222222']);
    assert.equal(merged.days['2026-12-18'].antigravity.total, 31_000);
    assert.equal(merged.updatedAt, '2026-12-18T14:00:00.000Z');
  });

  test('preserves partially-purged day when one session disappears from disk', () => {
    const existing = makeShard('m_aaaa111111', {
      '2026-11-18': {
        claude: makeProviderDay({
          inputUncached: 2_000,
          inputCached: 98_000,
          output: 4_000,
          thinking: 2_000,
          calls: 80,
          sessions: 2,
          sessionHashes: ['aaaa1111', 'bbbb2222'],
        }),
      },
    });

    // Session aaaa1111 was pruned, only bbbb2222 remains on disk
    const fresh = makeShard('m_aaaa111111', {
      '2026-11-18': {
        claude: makeProviderDay({
          inputUncached: 800,
          inputCached: 40_000,
          output: 1_500,
          thinking: 700,
          calls: 35,
          sessions: 1,
          sessionHashes: ['bbbb2222'],
        }),
      },
    });

    const merged = mergeMonotonic(existing, fresh);
    assert.equal(merged.days['2026-11-18'].claude.total, 104_000);
    assert.equal(merged.days['2026-11-18'].claude.calls, 80);
    assert.deepEqual(merged.days['2026-11-18'].claude.sessionHashes, ['aaaa1111', 'bbbb2222']);
  });

  test('accepts normal active-day growth cleanly', () => {
    const morning = makeShard(
      'm_aaaa111111',
      {
        '2026-12-18': {
          codex: makeProviderDay({
            inputUncached: 1_000,
            inputCached: 9_000,
            output: 500,
            thinking: 200,
            calls: 10,
            sessions: 1,
            sessionHashes: ['aaaa1111'],
          }),
        },
      },
      { updatedAt: '2026-12-18T09:00:00.000Z' },
    );

    const evening = makeShard(
      'm_aaaa111111',
      {
        '2026-12-18': {
          codex: makeProviderDay({
            inputUncached: 3_000,
            inputCached: 47_000,
            output: 2_000,
            thinking: 900,
            calls: 45,
            sessions: 2,
            sessionHashes: ['aaaa1111', 'bbbb2222'],
          }),
        },
      },
      { updatedAt: '2026-12-18T21:00:00.000Z' },
    );

    const merged = mergeMonotonic(morning, evening);
    assert.equal(merged.days['2026-12-18'].codex.total, 52_000);
    assert.equal(merged.days['2026-12-18'].codex.calls, 45);
    assert.deepEqual(merged.days['2026-12-18'].codex.sessionHashes, ['aaaa1111', 'bbbb2222']);
  });

  test('rejects mismatched machineId', () => {
    const a = makeShard('m_aaaa111111', {});
    const b = makeShard('m_bbbb222222', {});
    assert.throws(() => mergeMonotonic(a, b), /matching machineId/);
  });
});

describe('streak and cache hit rate math', () => {
  test('computeStreaks handles DST boundaries, leap years, and current streak anchors', () => {
    const dates = [
      '2026-03-07',
      '2026-03-08', // US DST spring forward
      '2026-03-09',
      '2026-03-10',
      '2026-10-31',
      '2026-11-01', // US DST fall back
      '2026-11-02',
      '2026-12-16',
      '2026-12-17',
    ];

    // Active yesterday (asOfDate = 2026-12-18): current streak is still alive (2 days)!
    const yesterdayAlive = computeStreaks(dates, '2026-12-18');
    assert.equal(yesterdayAlive.activeDays, 9);
    assert.equal(yesterdayAlive.longestStreakDays, 4);
    assert.deepEqual(yesterdayAlive.longestStreakSpan, ['2026-03-07', '2026-03-10']);
    assert.equal(yesterdayAlive.currentStreakDays, 2);

    // 2 days gap (asOfDate = 2026-12-19): current streak broken -> 0
    const broken = computeStreaks(dates, '2026-12-19');
    assert.equal(broken.currentStreakDays, 0);

    // Leap year boundary
    const leap = computeStreaks(['2028-02-28', '2028-02-29', '2028-03-01'], '2028-03-01');
    assert.equal(leap.longestStreakDays, 3);
    assert.equal(leap.currentStreakDays, 3);
  });

  test('computeCacheHitRatePct handles zero denominator and precision', () => {
    assert.equal(computeCacheHitRatePct(0, 0, 0), 0);
    assert.equal(computeCacheHitRatePct(9_419_589_068, 233_814_311, 17_565_524), 97.4);
    assert.equal(computeCacheHitRatePct(778_823_883, 85_342, 17_565_524), 97.78);
  });
});

describe('mergeShards cross-machine merging & deduplication', () => {
  test('merges disjoint multi-machine shards accurately and computes all ledger stats', () => {
    const macMini = makeShard(
      'm_1111111111',
      {
        '2026-12-15': {
          codex: makeProviderDay({
            inputUncached: 10_000,
            inputCached: 90_000,
            output: 5_000,
            thinking: 2_000,
            calls: 50,
            sessions: 2,
            sessionHashes: ['aaaa0001', 'aaaa0002'],
          }),
        },
        '2026-12-16': {
          codex: makeProviderDay({
            inputUncached: 20_000,
            inputCached: 180_000,
            output: 10_000,
            thinking: 4_000,
            calls: 100,
            sessions: 1,
            sessionHashes: ['aaaa0003'],
          }),
          claude: makeProviderDay({
            inputUncached: 1_000,
            inputCached: 45_000,
            cacheWrite: 4_000,
            output: 2_000,
            thinking: 1_000,
            calls: 20,
            sessions: 1,
            sessionHashes: ['cccc0001'],
          }),
        },
      },
      { updatedAt: '2026-12-18T10:00:00.000Z' },
    );

    const macbook = makeShard(
      'm_2222222222',
      {
        '2026-12-16': {
          codex: makeProviderDay({
            inputUncached: 5_000,
            inputCached: 45_000,
            output: 2_500,
            thinking: 1_000,
            calls: 25,
            sessions: 1,
            sessionHashes: ['bbbb0001'],
          }),
        },
        '2026-12-17': {
          antigravity: makeProviderDay({
            inputUncached: 8_000,
            inputCached: 72_000,
            output: 4_000,
            thinking: 1_500,
            calls: 30,
            sessions: 1,
            sessionHashes: ['dddd0001'],
          }),
        },
        '2026-12-18': {
          antigravity: makeProviderDay({
            inputUncached: 4_000,
            inputCached: 36_000,
            output: 2_000,
            thinking: 800,
            calls: 15,
            sessions: 1,
            sessionHashes: ['dddd0002'],
          }),
        },
      },
      { updatedAt: '2026-12-18T15:00:00.000Z' },
    );

    const ledger = mergeShards([macMini, macbook], { asOfDate: '2026-12-18' });

    assert.equal(ledger.schemaVersion, 1);
    assert.equal(ledger.machines, 2);
    assert.equal(ledger.updatedAt, '2026-12-18T15:00:00.000Z');
    assert.match(ledger.scopeNote, /2 machines/);

    // 2026-12-16 codex combined: 210,000 + 52,500 = 262,500; claude: 52,000 -> total 314,500
    assert.equal(ledger.totals.peakDay.date, '2026-12-16');
    assert.equal(ledger.totals.peakDay.total, 314_500);
    assert.equal(ledger.totals.peakDay.codex, 262_500);
    assert.equal(ledger.totals.peakDay.claude, 52_000);
    assert.equal(ledger.totals.peakDay.antigravity, 0);
    assert.equal(ledger.totals.peakDay.calls, 145);

    // Combined streak: Dec 15, 16, 17, 18 = 4 consecutive days!
    assert.equal(ledger.totals.activeDays, 4);
    assert.equal(ledger.totals.longestStreakDays, 4);
    assert.equal(ledger.totals.currentStreakDays, 4);

    // Provider-specific streaks:
    assert.equal(ledger.providers.codex.activeDays, 2);
    assert.equal(ledger.providers.codex.longestStreakDays, 2);
    assert.equal(ledger.providers.codex.currentStreakDays, 0); // last active Dec 16
    assert.equal(ledger.providers.codex.sessions, 4);

    assert.equal(ledger.providers.antigravity.activeDays, 2);
    assert.equal(ledger.providers.antigravity.currentStreakDays, 2); // Dec 17-18

    // Window is Sunday-aligned and >= 26 weeks
    const startDow = new Date(`${ledger.window.start}T00:00:00Z`).getUTCDay();
    assert.equal(startDow, 0);
    assert.equal(ledger.window.end, '2026-12-18');
    assert.equal(ledger.window.weeks, 26);

    assert.equal(validateMergedLedger(ledger).ok, true);
    assert.ok(serializeLedger(ledger).endsWith('\n'));
  });

  test('deduplicates 100% overlapping and subset sessionHashes across machines without double counting', () => {
    const machineA = makeShard('m_1111111111', {
      '2026-12-18': {
        codex: makeProviderDay({
          inputUncached: 10_000,
          inputCached: 90_000,
          output: 5_000,
          calls: 40,
          sessions: 2,
          sessionHashes: ['11111111', '22222222'],
        }),
      },
    });

    // Machine B synced session 11111111 (subset) — order shouldn't matter!
    const machineB = makeShard('m_2222222222', {
      '2026-12-18': {
        codex: makeProviderDay({
          inputUncached: 5_000,
          inputCached: 45_000,
          output: 2_500,
          calls: 20,
          sessions: 1,
          sessionHashes: ['11111111'],
        }),
      },
    });

    const ab = mergeShards([machineA, machineB], { asOfDate: '2026-12-18' });
    const ba = mergeShards([machineB, machineA], { asOfDate: '2026-12-18' });

    assert.equal(ab.totals.totalTokens, 105_000);
    assert.equal(ba.totals.totalTokens, 105_000);
    assert.equal(ab.providers.codex.sessions, 2);
    assert.equal(ba.providers.codex.sessions, 2);
  });

  test('handles partial sessionHash overlap across machines proportionally', () => {
    const machineA = makeShard('m_1111111111', {
      '2026-12-18': {
        codex: makeProviderDay({
          inputUncached: 10_000,
          inputCached: 90_000,
          output: 5_000,
          thinking: 2_000,
          calls: 40,
          sessions: 2,
          sessionHashes: ['11111111', '22222222'],
        }),
      },
    });

    // Machine B shares 22222222 and adds novel 33333333 (1 of 2 sessions novel = 50%)
    const machineB = makeShard('m_2222222222', {
      '2026-12-18': {
        codex: makeProviderDay({
          inputUncached: 10_000,
          inputCached: 90_000,
          output: 5_000,
          thinking: 2_000,
          calls: 40,
          sessions: 2,
          sessionHashes: ['22222222', '33333333'],
        }),
      },
    });

    const ledger = mergeShards([machineA, machineB], { asOfDate: '2026-12-18' });
    // 105,000 + 50% of 105,000 = 157,500 (instead of naive 210,000)
    assert.equal(ledger.totals.totalTokens, 157_500);
    assert.equal(ledger.totals.apiCalls, 60);
    assert.equal(ledger.providers.codex.sessions, 3);
  });

  test('collapses duplicate machineId shards monotonically without double counting', () => {
    const older = makeShard(
      'm_1111111111',
      {
        '2026-11-01': { claude: makeProviderDay({ sessionHashes: ['aaaa1111'] }) },
        '2026-12-18': { codex: makeProviderDay({ sessionHashes: ['bbbb2222'] }) },
      },
      { updatedAt: '2026-12-18T08:00:00.000Z' },
    );
    const newer = makeShard(
      'm_1111111111',
      {
        '2026-12-18': {
          codex: makeProviderDay({
            inputUncached: 2_000,
            inputCached: 18_000,
            output: 1_000,
            calls: 20,
            sessions: 2,
            sessionHashes: ['bbbb2222', 'cccc3333'],
          }),
        },
      },
      { updatedAt: '2026-12-18T18:00:00.000Z' },
    );

    const ledger = mergeShards([older, newer], { asOfDate: '2026-12-18' });
    assert.equal(ledger.machines, 1);
    assert.equal(ledger.daily.length, 2);
    assert.equal(ledger.providers.claude.totalTokens, 10_500); // preserved purged day
    assert.equal(ledger.providers.codex.totalTokens, 21_000); // NOT 31,500
  });

  test('handles empty shards array cleanly with zeroed valid ledger', () => {
    const ledger = mergeShards([], {
      updatedAt: '2026-12-18T12:00:00.000Z',
      asOfDate: '2026-12-18',
      weeks: 52,
    });
    assert.equal(ledger.machines, 0);
    assert.equal(ledger.totals.totalTokens, 0);
    assert.equal(ledger.totals.peakDay.date, null);
    assert.equal(ledger.window.weeks, 52);
    assert.deepEqual(ledger.daily, []);
    for (const p of PROVIDERS) {
      assert.equal(ledger.providers[p].totalTokens, 0);
      assert.equal(ledger.providers[p].peakDay.date, null);
    }
    assert.equal(validateMergedLedger(ledger).ok, true);
  });

  test('loadShardsFromDir loads valid shards and rejects contaminated shards', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tokenheat-test-'));
    try {
      const validShard = makeShard('m_abcdef1234', {
        '2026-12-18': { codex: makeProviderDay() },
      });
      writeFileSync(join(dir, 'm_abcdef1234.json'), serializeShard(validShard));

      const loaded = loadShardsFromDir(dir);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].machineId, 'm_abcdef1234');

      // Add a contaminated shard with a forbidden field
      writeFileSync(
        join(dir, 'm_bad0000000.json'),
        JSON.stringify({ ...validShard, machineId: 'm_bad0000000', cwd: '/Users/alice/secret' }),
      );
      assert.throws(() => loadShardsFromDir(dir), /Invalid shard m_bad0000000\.json/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
