import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  README_END_MARKER,
  README_START_MARKER,
  buildReadmeBlock,
  formatCompactTokens,
  runCli,
  runPrivacyAudit,
  updateReadmeWithHeatmap,
} from '../src/cli.mjs';
import { mergeShards } from '../src/merge.mjs';
import {
  PARSER_VERSION,
  SCHEMA_VERSION,
  computeMachineId,
  hashSessionId,
  serializeShard,
} from '../src/schema.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'tokenheat.js');

function createCaptureIo() {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: { write: (chunk) => { out += String(chunk); return true; } },
      stderr: { write: (chunk) => { err += String(chunk); return true; } },
    },
    get stdout() {
      return out;
    },
    get stderr() {
      return err;
    },
  };
}

function makeSampleShard(seed = 'machine-alpha', overrides = {}) {
  const machineId = computeMachineId(seed, 'test-salt');
  return {
    schemaVersion: SCHEMA_VERSION,
    parserVersion: PARSER_VERSION,
    machineId,
    sourceKind: 'local',
    timezone: 'UTC',
    updatedAt: '2026-12-18T12:00:00.000Z',
    days: {
      '2026-12-17': {
        codex: {
          inputUncached: 120_000,
          inputCached: 1_800_000,
          cacheWrite: 0,
          output: 45_000,
          thinking: 12_000,
          total: 1_965_000,
          calls: 24,
          sessions: 2,
          sessionHashes: [
            hashSessionId('sess-a1', 'test-salt'),
            hashSessionId('sess-a2', 'test-salt'),
          ].sort(),
        },
        claude: {
          inputUncached: 40_000,
          inputCached: 420_000,
          cacheWrite: 30_000,
          output: 18_000,
          thinking: 6_000,
          total: 508_000,
          calls: 11,
          sessions: 1,
          sessionHashes: [hashSessionId('sess-c1', 'test-salt')],
        },
      },
      '2026-12-18': {
        codex: {
          inputUncached: 200_000,
          inputCached: 3_100_000,
          cacheWrite: 0,
          output: 80_000,
          thinking: 25_000,
          total: 3_380_000,
          calls: 42,
          sessions: 2,
          sessionHashes: [
            hashSessionId('sess-a3', 'test-salt'),
            hashSessionId('sess-a4', 'test-salt'),
          ].sort(),
        },
        antigravity: {
          inputUncached: 65_000,
          inputCached: 510_000,
          cacheWrite: 0,
          output: 28_000,
          thinking: 9_000,
          total: 603_000,
          calls: 14,
          sessions: 1,
          sessionHashes: [hashSessionId('sess-g1', 'test-salt')],
        },
      },
    },
    ...overrides,
  };
}

test('bin/tokenheat.js exists, has node shebang, and is executable', () => {
  assert.equal(existsSync(BIN_PATH), true);
  const content = readFileSync(BIN_PATH, 'utf8');
  assert.ok(content.startsWith('#!/usr/bin/env node\n'));
  const mode = statSync(BIN_PATH).mode;
  assert.ok((mode & 0o111) !== 0, 'bin/tokenheat.js must have executable permissions');

  const versionOut = execFileSync(process.execPath, [BIN_PATH, '--version'], {
    encoding: 'utf8',
  });
  assert.equal(versionOut.trim(), PARSER_VERSION);
});

test('runCli handles --help, --version, subcommand help, and unknown commands', async () => {
  const capHelp = createCaptureIo();
  assert.equal(await runCli(['--help'], capHelp.io), 0);
  assert.match(capHelp.stdout, /tokenheat <command>/);
  assert.match(capHelp.stdout, /\bscan\b/);
  assert.match(capHelp.stdout, /\brender\b/);
  assert.match(capHelp.stdout, /\baudit\b/);
  assert.match(capHelp.stdout, /\bdoctor\b/);
  assert.match(capHelp.stdout, /\binit\b/);

  for (const cmd of ['scan', 'render', 'audit', 'doctor', 'init']) {
    const capSub = createCaptureIo();
    assert.equal(await runCli([cmd, '--help'], capSub.io), 0);
    assert.match(capSub.stdout, new RegExp(`Usage: tokenheat ${cmd}`));
  }

  const capUnknown = createCaptureIo();
  assert.equal(await runCli(['nonexistent'], capUnknown.io), 1);
  assert.match(capUnknown.stderr, /unknown command "nonexistent"/);
});

test('formatCompactTokens formats counts across B/M/K/raw scales', () => {
  assert.equal(formatCompactTokens(0), '0');
  assert.equal(formatCompactTokens(842), '842');
  assert.equal(formatCompactTokens(14_250), '14.3K');
  assert.equal(formatCompactTokens(792_400_000), '792M');
  assert.equal(formatCompactTokens(9_704_000_000), '9.70B');
});

test('runPrivacyAudit passes clean shards/ledgers and catches PII, paths, secrets, hostnames, and usernames', () => {
  const cleanShard = makeSampleShard();
  const cleanAudit = runPrivacyAudit(cleanShard, serializeShard(cleanShard), {
    kind: 'shard',
    hostname: 'workstation-alpha.local',
    username: 'jdoe_dev',
    homedir: '/Users/jdoe_dev',
  });
  assert.equal(cleanAudit.ok, true);
  assert.equal(cleanAudit.violations.length, 0);

  // Tainted with forbidden key + local path + hostname + secret
  const taintedShard = {
    ...cleanShard,
    cwd: '/Users/jdoe_dev/code/private-repo',
    timezone: 'workstation-alpha',
  };
  const taintedAudit = runPrivacyAudit(taintedShard, JSON.stringify(taintedShard), {
    kind: 'shard',
    hostname: 'workstation-alpha.local',
    username: 'jdoe_dev',
    homedir: '/Users/jdoe_dev',
  });
  assert.equal(taintedAudit.ok, false);
  assert.ok(taintedAudit.violations.some((v) => v.includes('disallowed key')));
  assert.ok(taintedAudit.violations.some((v) => v.includes('home directory')));
  assert.ok(taintedAudit.violations.some((v) => v.includes('hostname')));

  // Tainted ledger scopeNote with secret token
  const cleanLedger = mergeShards([cleanShard]);
  const secretLedger = {
    ...cleanLedger,
    scopeNote: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTYifQ.sigvalue123456',
  };
  const secretAudit = runPrivacyAudit(secretLedger, JSON.stringify(secretLedger), {
    kind: 'ledger',
  });
  assert.equal(secretAudit.ok, false);
  assert.ok(secretAudit.violations.length > 0);
});

test('tokenheat audit --file validates clean shard and rejects tainted shard', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'tokenheat-cli-audit-'));
  try {
    const cleanShard = makeSampleShard();
    const cleanFile = path.join(tmpDir, 'clean.json');
    writeFileSync(cleanFile, serializeShard(cleanShard), 'utf8');

    const capClean = createCaptureIo();
    const cleanCode = await runCli(['audit', '--file', cleanFile], capClean.io);
    assert.equal(cleanCode, 0);
    assert.deepEqual(JSON.parse(capClean.stdout), cleanShard);
    assert.match(capClean.stderr, /tokenheat privacy audit \(shard\): PASS/);

    const badFile = path.join(tmpDir, 'bad.json');
    writeFileSync(
      badFile,
      JSON.stringify({ ...cleanShard, repo: 'secret-client-repo' }, null, 2),
      'utf8',
    );
    const capBad = createCaptureIo();
    const badCode = await runCli(['audit', '--file', badFile], capBad.io);
    assert.equal(badCode, 1);
    assert.match(capBad.stderr, /tokenheat privacy audit \(shard\): FAIL/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tokenheat doctor reports runtime and provider diagnostics cleanly', async () => {
  const capText = createCaptureIo();
  const codeText = await runCli(['doctor'], capText.io);
  assert.equal(codeText, 0);
  assert.match(capText.stdout, /tokenheat doctor/);
  assert.match(capText.stdout, /Node\.js v\d+/);
  assert.match(capText.stdout, /Built-in node:sqlite/);
  assert.match(capText.stdout, /Codex \(~\/\.codex\)/);
  assert.match(capText.stdout, /Claude \(~\/\.claude\)/);
  assert.match(capText.stdout, /Antigravity \(~\/\.gemini\/antigravity\)/);

  const capJson = createCaptureIo();
  const codeJson = await runCli(['doctor', '--json'], capJson.io);
  assert.equal(codeJson, 0);
  const parsed = JSON.parse(capJson.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.runtime.nodeOk, true);
  assert.equal(parsed.runtime.sqliteOk, true);
  assert.ok('codex' in parsed.providers);
  assert.ok('claude' in parsed.providers);
  assert.ok('antigravity' in parsed.providers);
});

test('tokenheat init scaffolds workflow, shard dir, README markers idempotently, and prints automation snippets', async () => {
  const tmpRepo = mkdtempSync(path.join(os.tmpdir(), 'tokenheat-cli-init-'));
  try {
    writeFileSync(path.join(tmpRepo, 'README.md'), '# My Profile\n\nHello world.\n', 'utf8');

    const cap1 = createCaptureIo();
    const code1 = await runCli(['init', '--repo', tmpRepo], cap1.io);
    assert.equal(code1, 0);

    const wfPath = path.join(tmpRepo, '.github', 'workflows', 'tokenheat.yml');
    assert.equal(existsSync(wfPath), true);
    const wfContent = readFileSync(wfPath, 'utf8');
    assert.match(wfContent, /uses: sunnybharne\/tokenheat@main/);
    assert.match(wfContent, /data-dir: tokenheat\/machines/);
    assert.match(wfContent, /output-dir: tokenheat/);
    assert.match(wfContent, /readme-path: README\.md/);
    assert.match(wfContent, /weeks: '52'/);

    assert.equal(existsSync(path.join(tmpRepo, 'tokenheat', 'machines', '.gitkeep')), true);

    const readme = readFileSync(path.join(tmpRepo, 'README.md'), 'utf8');
    assert.ok(readme.includes(README_START_MARKER));
    assert.ok(readme.includes(README_END_MARKER));

    // Automation snippets included without leaking current home directory
    assert.match(cap1.stdout, /com\.tokenheat\.sync/);
    assert.match(cap1.stdout, /crontab -e/);
    assert.equal(cap1.stdout.includes(os.homedir()), false);

    // Second run is idempotent
    const cap2 = createCaptureIo();
    const code2 = await runCli(['init', '--repo', tmpRepo], cap2.io);
    assert.equal(code2, 0);
    assert.match(cap2.stdout, /already contains TOKENHEAT markers/);
    assert.match(cap2.stdout, /exists \(use --force to overwrite\)/);
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('tokenheat render merges machine shards, writes ledger + dark/light SVGs, and updates README <picture> block', async () => {
  const tmpRepo = mkdtempSync(path.join(os.tmpdir(), 'tokenheat-cli-render-'));
  try {
    const machinesDir = path.join(tmpRepo, 'data', 'machines');
    const outDir = path.join(tmpRepo, 'assets');
    const ledgerPath = path.join(tmpRepo, 'data', 'ai-usage.json');
    const readmePath = path.join(tmpRepo, 'README.md');
    mkdirSync(machinesDir, { recursive: true });

    const shardA = makeSampleShard('machine-alpha');
    const shardB = makeSampleShard('machine-beta', {
      days: {
        '2026-12-18': {
          claude: {
            inputUncached: 50_000,
            inputCached: 500_000,
            cacheWrite: 10_000,
            output: 20_000,
            thinking: 5_000,
            total: 580_000,
            calls: 9,
            sessions: 1,
            sessionHashes: [hashSessionId('sess-b-only', 'test-salt')],
          },
        },
      },
    });

    writeFileSync(path.join(machinesDir, `${shardA.machineId}.json`), serializeShard(shardA), 'utf8');
    writeFileSync(path.join(machinesDir, `${shardB.machineId}.json`), serializeShard(shardB), 'utf8');

    writeFileSync(
      readmePath,
      [
        '# Demo Profile',
        '',
        README_START_MARKER,
        'placeholder',
        README_END_MARKER,
        '',
        'Footer line.',
        '',
      ].join('\n'),
      'utf8',
    );

    const cap = createCaptureIo();
    const code = await runCli(
      [
        'render',
        '--input',
        machinesDir,
        '--out',
        outDir,
        '--ledger',
        ledgerPath,
        '--readme',
        readmePath,
        '--link',
        'https://example.com/#ai-activity',
      ],
      cap.io,
    );
    assert.equal(code, 0);

    assert.equal(existsSync(ledgerPath), true);
    assert.equal(existsSync(path.join(outDir, 'ai-usage-light.svg')), true);
    assert.equal(existsSync(path.join(outDir, 'ai-usage-dark.svg')), true);

    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger.machines, 2);
    assert.equal(ledger.window.weeks, 52);
    assert.equal(ledger.totals.totalTokens, 1_965_000 + 508_000 + 3_380_000 + 603_000 + 580_000);

    const lightSvg = readFileSync(path.join(outDir, 'ai-usage-light.svg'), 'utf8');
    const darkSvg = readFileSync(path.join(outDir, 'ai-usage-dark.svg'), 'utf8');
    assert.ok(lightSvg.startsWith('<svg '));
    assert.ok(darkSvg.startsWith('<svg '));
    assert.match(lightSvg, /width="872"/);
    assert.match(darkSvg, /width="872"/);
    assert.doesNotMatch(lightSvg, /<script/i);
    assert.doesNotMatch(darkSvg, /<script/i);
    assert.notEqual(lightSvg, darkSvg);

    const updatedReadme = readFileSync(readmePath, 'utf8');
    assert.ok(updatedReadme.includes('# Demo Profile'));
    assert.ok(updatedReadme.includes('Footer line.'));
    assert.ok(updatedReadme.includes('<picture>'));
    assert.ok(updatedReadme.includes('prefers-color-scheme: dark'));
    assert.ok(updatedReadme.includes('srcset="assets/ai-usage-dark.svg"'));
    assert.ok(updatedReadme.includes('srcset="assets/ai-usage-light.svg"'));
    assert.ok(updatedReadme.includes('<a href="https://example.com/#ai-activity">'));
    assert.ok(updatedReadme.includes('https://github.com/sunnybharne/tokenheat'));

    // Also verify rendering directly from an existing ai-usage.json ledger file (compact 26w)
    const outFromLedger = path.join(tmpRepo, 'assets-from-ledger');
    const capLedger = createCaptureIo();
    const codeLedger = await runCli(
      ['render', '--input', ledgerPath, '--out', outFromLedger, '--weeks', '26'],
      capLedger.io,
    );
    assert.equal(codeLedger, 0);
    assert.equal(existsSync(path.join(outFromLedger, 'ai-usage-light.svg')), true);
    assert.equal(existsSync(path.join(outFromLedger, 'ai-usage-dark.svg')), true);
    assert.match(readFileSync(path.join(outFromLedger, 'ai-usage-dark.svg'), 'utf8'), /width="600"/);
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('updateReadmeWithHeatmap fails cleanly when markers are absent', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'tokenheat-cli-readme-'));
  try {
    const readmePath = path.join(tmpDir, 'README.md');
    writeFileSync(readmePath, '# No Markers Here\n', 'utf8');
    const ledger = mergeShards([makeSampleShard()]);

    assert.throws(
      () =>
        updateReadmeWithHeatmap(readmePath, ledger, {
          lightSvgPath: path.join(tmpDir, 'ai-usage-light.svg'),
          darkSvgPath: path.join(tmpDir, 'ai-usage-dark.svg'),
        }),
      /missing <!-- TOKENHEAT:START -->/i,
    );

    const block = buildReadmeBlock(ledger, {
      lightSrc: 'tokenheat/ai-usage-light.svg',
      darkSrc: 'tokenheat/ai-usage-dark.svg',
    });
    assert.ok(block.includes('<picture>'));
    assert.ok(block.includes('tokenheat/ai-usage-dark.svg'));
    assert.ok(block.includes('tokenheat/ai-usage-light.svg'));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('action.yml and .github/workflows/ci.yml are properly configured', () => {
  const actionYml = readFileSync(path.join(REPO_ROOT, 'action.yml'), 'utf8');
  assert.match(actionYml, /using:\s*composite/);
  assert.match(actionYml, /data-dir:/);
  assert.match(actionYml, /output-dir:/);
  assert.match(actionYml, /readme-path:/);
  assert.match(actionYml, /weeks:/);
  assert.match(actionYml, /default:\s*'52'/);
  assert.match(actionYml, /github\.action_path/);
  assert.match(actionYml, /bin\/tokenheat\.js/);

  const ciYml = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciYml, /node-version:\s*'24'/);
  assert.match(ciYml, /node --test/);
});
