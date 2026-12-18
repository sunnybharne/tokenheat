import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';

import { loadShardsFromDir, mergeMonotonic, mergeShards } from './merge.mjs';
import {
  PARSER_VERSION,
  PROVIDERS,
  PROVIDER_META,
  auditPrivacy,
  isValidMachineId,
  sanitizeMachineShard,
  serializeLedger,
  serializeShard,
  validateMachineShard,
  validateMergedLedger,
} from './schema.mjs';

export const README_START_MARKER = '<!-- TOKENHEAT:START -->';
export const README_END_MARKER = '<!-- TOKENHEAT:END -->';
const MIN_NODE_VERSION = [22, 15, 0];

const SAFE_SCHEMA_LITERALS = new Set([
  'local',
  'utc',
  'codex',
  'claude',
  'antigravity',
  'gpt',
  'gemini',
  'days',
  'total',
  'calls',
  'output',
  'thinking',
  'sessions',
  'timezone',
  'machines',
  'window',
  'totals',
  'providers',
  'daily',
  'date',
]);

const EXTRA_RAW_PRIVACY_PATTERNS = [
  {
    name: 'local-tool-dir',
    re: /(?:^|[\s"'=(/\\])(?:\.codex|\.claude|\.gemini|Application Support\/Claude|local-agent-mode-sessions)(?:$|[\s"'/\\])/i,
  },
  {
    name: 'private-key-header',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  {
    name: 'jwt-token',
    re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
];

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/**
 * Formats large integer token totals into compact readable strings (e.g. 9.70B, 792M, 14.2K).
 * @param {number} n
 * @returns {string}
 */
export function formatCompactTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) {
    const m = n / 1e6;
    return `${m >= 100 ? m.toFixed(0) : m >= 10 ? m.toFixed(1) : m.toFixed(2)}M`;
  }
  if (n >= 1e3) {
    const k = n / 1e3;
    return `${k >= 100 ? k.toFixed(0) : k.toFixed(1)}K`;
  }
  return String(Math.round(n));
}

function escapeHtmlAttr(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function toPosixRelative(fromDir, targetPath) {
  const rel = path.relative(path.resolve(fromDir), path.resolve(targetPath));
  return rel.split(path.sep).join('/');
}

function formatDisplayPath(targetPath, cwd = process.cwd()) {
  const resolved = path.resolve(targetPath);
  const resolvedCwd = path.resolve(cwd);
  const isFsRoot = resolvedCwd === path.parse(resolvedCwd).root;
  if (!isFsRoot) {
    const rel = path.relative(resolvedCwd, resolved);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join('/');
    }
  }
  const home = os.homedir();
  if (resolved === home) return '~';
  if (resolved.startsWith(`${home}${path.sep}`)) {
    return `~/${resolved.slice(home.length + 1).split(path.sep).join('/')}`;
  }
  return resolved;
}

function parseWeeks(rawValue, fallback = 52) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return fallback;
  }
  const n = Number(rawValue);
  if (n !== 26 && n !== 52) {
    throw new Error(`Invalid --weeks value "${rawValue}": expected 26 or 52`);
  }
  return n;
}

function parseYear(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return undefined;
  }
  const n = Number(rawValue);
  if (!Number.isInteger(n) || n < 2000 || n > 2100) {
    throw new Error(`Invalid --year value "${rawValue}": expected a 4-digit year (2000-2100)`);
  }
  return n;
}

function getDefaultTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function pluralize(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function parseSemverTuple(versionString) {
  const cleaned = String(versionString).replace(/^v/i, '');
  const parts = cleaned.split('.').map((p) => Number.parseInt(p, 10) || 0);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function countFilesRecursive(dirPath, predicate) {
  if (!existsSync(dirPath)) return 0;
  let count = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && predicate(entry.name, fullPath)) {
        count += 1;
      }
    }
  }
  return count;
}

function formatDateSpan(daily) {
  if (!Array.isArray(daily) || daily.length === 0) return '';
  const first = daily[0]?.date;
  const last = daily[daily.length - 1]?.date;
  if (!first || !last) return '';

  const [y1, m1] = first.split('-').map(Number);
  const [y2, m2] = last.split('-').map(Number);
  const mon1 = SHORT_MONTHS[(m1 || 1) - 1] || '';
  const mon2 = SHORT_MONTHS[(m2 || 1) - 1] || '';
  if (!mon1 || !mon2) return '';

  if (y1 === y2 && m1 === m2) return `${mon1} ${y1}`;
  if (y1 === y2) return `${mon1}–${mon2} ${y1}`;
  return `${mon1} ${y1}–${mon2} ${y2}`;
}

function formatProviderList(ledger) {
  const active = PROVIDERS.filter((p) => (ledger?.providers?.[p]?.totalTokens ?? 0) > 0).map(
    (p) => PROVIDER_META[p].label,
  );
  const names = active.length > 0 ? active : PROVIDERS.map((p) => PROVIDER_META[p].label);
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

/**
 * Builds the GitHub dark/light `<picture>` markup block for embedding in README.md.
 *
 * @param {import('./schema.mjs').MergedLedger} ledger
 * @param {{
 *   lightSrc: string,
 *   darkSrc: string,
 *   linkUrl?: string
 * }} options
 * @returns {string}
 */
export function buildReadmeBlock(ledger, options) {
  const lightSrc = escapeHtmlAttr(options.lightSrc);
  const darkSrc = escapeHtmlAttr(options.darkSrc);
  const totalStr = formatCompactTokens(ledger?.totals?.totalTokens ?? 0);
  const activeDays = ledger?.totals?.activeDays ?? 0;
  const providerList = formatProviderList(ledger);
  const dateSpan = formatDateSpan(ledger?.daily);
  const spanSuffix = dateSpan ? ` (${dateSpan})` : '';
  const dayWord = activeDays === 1 ? 'day' : 'days';

  const altText = escapeHtmlAttr(
    `Daily AI coding token activity across ${providerList}: ${totalStr} tokens over ${activeDays} active ${dayWord}${spanSuffix}`,
  );

  const pictureLines = [
    '<picture>',
    `  <source media="(prefers-color-scheme: dark)" srcset="${darkSrc}">`,
    `  <source media="(prefers-color-scheme: light)" srcset="${lightSrc}">`,
    `  <img src="${lightSrc}" alt="${altText}" width="100%">`,
    '</picture>',
  ];

  let graphicBlock;
  if (options.linkUrl) {
    const safeLink = escapeHtmlAttr(options.linkUrl);
    graphicBlock = [
      `<a href="${safeLink}">`,
      ...pictureLines.map((line) => `  ${line}`),
      '</a>',
    ].join('\n');
  } else {
    graphicBlock = pictureLines.join('\n');
  }

  const captionParts = [`${totalStr} tokens across ${providerList}${spanSuffix}`];
  if (options.linkUrl) {
    const safeLink = escapeHtmlAttr(options.linkUrl);
    let linkLabel = 'interactive breakdown';
    try {
      const parsed = new URL(options.linkUrl);
      if (parsed.hostname) {
        linkLabel = `interactive breakdown on ${parsed.hostname.replace(/^www\./, '')}`;
      }
    } catch {
      // Keep default label for relative links.
    }
    captionParts.push(`<a href="${safeLink}">${escapeHtmlAttr(linkLabel)}</a>`);
  }
  captionParts.push(
    'Generated with <a href="https://github.com/sunnybharne/tokenheat">tokenheat</a>',
  );

  return [
    README_START_MARKER,
    graphicBlock,
    '',
    `<sub>${captionParts.join(' · ')}</sub>`,
    README_END_MARKER,
  ].join('\n');
}

/**
 * Replaces the section bounded by `<!-- TOKENHEAT:START -->` and `<!-- TOKENHEAT:END -->`
 * in a target README.md file.
 *
 * @param {string} readmePath
 * @param {import('./schema.mjs').MergedLedger} ledger
 * @param {{ lightSvgPath: string, darkSvgPath: string, linkUrl?: string }} options
 * @returns {{ updated: boolean, readmePath: string }}
 */
export function updateReadmeWithHeatmap(readmePath, ledger, options) {
  const resolvedReadme = path.resolve(readmePath);
  if (!existsSync(resolvedReadme)) {
    throw new Error(`README not found at ${resolvedReadme}`);
  }

  const original = readFileSync(resolvedReadme, 'utf8');
  const startIdx = original.indexOf(README_START_MARKER);
  const endIdx = original.indexOf(README_END_MARKER);

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(
      `README at ${resolvedReadme} is missing ${README_START_MARKER} ... ${README_END_MARKER} markers. Run "tokenheat init" or add the markers manually.`,
    );
  }

  const readmeDir = path.dirname(resolvedReadme);
  const replacement = buildReadmeBlock(ledger, {
    lightSrc: toPosixRelative(readmeDir, options.lightSvgPath),
    darkSrc: toPosixRelative(readmeDir, options.darkSvgPath),
    linkUrl: options.linkUrl,
  });

  const next =
    original.slice(0, startIdx) +
    replacement +
    original.slice(endIdx + README_END_MARKER.length);

  if (next === original) {
    return { updated: false, readmePath: resolvedReadme };
  }

  writeFileSync(resolvedReadme, next, 'utf8');
  return { updated: true, readmePath: resolvedReadme };
}

function collectStringValues(node, out = []) {
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectStringValues(item, out);
    return out;
  }
  if (node !== null && typeof node === 'object') {
    for (const val of Object.values(node)) collectStringValues(val, out);
  }
  return out;
}

/**
 * Runs a comprehensive privacy and schema allowlist check on a MachineShard or MergedLedger
 * before anything touches disk or Git.
 *
 * @param {unknown} payload
 * @param {string} [serializedJson]
 * @param {{ kind?: 'shard' | 'ledger', hostname?: string, username?: string, homedir?: string }} [options]
 * @returns {{
 *   ok: boolean,
 *   kind: 'shard' | 'ledger',
 *   checks: Array<{ name: string, ok: boolean, detail: string }>,
 *   violations: string[]
 * }}
 */
export function runPrivacyAudit(payload, serializedJson, options = {}) {
  const kind =
    options.kind ||
    (payload && typeof payload === 'object' && 'machineId' in payload ? 'shard' : 'ledger');

  const jsonText =
    typeof serializedJson === 'string' ? serializedJson : `${JSON.stringify(payload, null, 2)}\n`;

  const schemaResult =
    kind === 'shard' ? validateMachineShard(payload) : validateMergedLedger(payload);
  const privacyResult = auditPrivacy(payload);

  /** @type {string[]} */
  const rawLeakViolations = [];

  for (const rule of EXTRA_RAW_PRIVACY_PATTERNS) {
    if (rule.re.test(jsonText)) {
      rawLeakViolations.push(`serialized payload matches forbidden pattern (${rule.name})`);
    }
  }

  const homedir = options.homedir ?? os.homedir();
  if (homedir && homedir.length >= 4 && jsonText.includes(homedir)) {
    rawLeakViolations.push('serialized payload contains local home directory path');
  }

  const stringValues = collectStringValues(payload);
  const lowerValues = stringValues.map((v) => v.toLowerCase());

  const hostname = options.hostname ?? os.hostname();
  const hostCandidates = new Set();
  if (hostname) {
    const lowerHost = hostname.toLowerCase();
    if (lowerHost.length >= 4 && !SAFE_SCHEMA_LITERALS.has(lowerHost)) {
      hostCandidates.add(lowerHost);
    }
    const shortHost = lowerHost.split('.')[0];
    if (shortHost && shortHost.length >= 4 && !SAFE_SCHEMA_LITERALS.has(shortHost)) {
      hostCandidates.add(shortHost);
    }
  }

  let username = options.username;
  if (username === undefined) {
    try {
      username = os.userInfo().username;
    } catch {
      username = '';
    }
  }
  const userLower = username ? username.toLowerCase() : '';

  /** @type {string[]} */
  const identityViolations = [];
  for (const candidate of hostCandidates) {
    if (lowerValues.some((v) => v.includes(candidate))) {
      identityViolations.push('payload string value contains local hostname');
      break;
    }
  }
  if (userLower && userLower.length >= 4 && !SAFE_SCHEMA_LITERALS.has(userLower)) {
    if (lowerValues.some((v) => v.includes(userLower))) {
      identityViolations.push('payload string value contains local OS username');
    }
  }

  const allViolations = [
    ...schemaResult.errors,
    ...privacyResult.violations.map((v) => `privacy: ${v}`),
    ...rawLeakViolations,
    ...identityViolations,
  ];
  const uniqueViolations = Array.from(new Set(allViolations));

  const checks = [
    {
      name: 'Schema allowlist',
      ok: schemaResult.ok,
      detail: schemaResult.ok
        ? `Strict ${kind} schema passed (allowlisted keys & integer counters only)`
        : `${schemaResult.errors.length} schema error(s)`,
    },
    {
      name: 'Zero paths / secrets / PII',
      ok: privacyResult.ok && rawLeakViolations.length === 0,
      detail:
        privacyResult.ok && rawLeakViolations.length === 0
          ? 'No local paths, prompts, emails, secrets, IPs, or billing fields detected'
          : `${privacyResult.violations.length + rawLeakViolations.length} leak pattern(s) detected`,
    },
    {
      name: 'Zero hostname / username',
      ok: identityViolations.length === 0,
      detail:
        identityViolations.length === 0
          ? 'Local hostname, username, and home directory absent from payload'
          : identityViolations.join('; '),
    },
  ];

  return {
    ok: uniqueViolations.length === 0,
    kind,
    checks,
    violations: uniqueViolations,
  };
}

async function loadParsersModule() {
  try {
    return await import('./parsers/index.mjs');
  } catch (error) {
    throw new Error(
      `Failed to load local parsers (src/parsers/index.mjs): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function loadRendererModule() {
  try {
    return await import('./svg/render.mjs');
  } catch (error) {
    throw new Error(
      `Failed to load SVG renderer (src/svg/render.mjs): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function summarizeShardCounts(shard) {
  const dayKeys = Object.keys(shard.days || {});
  let totalTokens = 0;
  let totalCalls = 0;
  const seenSessions = new Set();
  const providerTotals = { codex: 0, claude: 0, antigravity: 0 };

  for (const day of Object.values(shard.days || {})) {
    for (const provider of PROVIDERS) {
      const p = day[provider];
      if (!p) continue;
      totalTokens += p.total;
      totalCalls += p.calls;
      providerTotals[provider] += p.total;
      for (const h of p.sessionHashes || []) seenSessions.add(`${provider}:${h}`);
    }
  }

  return {
    days: dayKeys.length,
    totalTokens,
    totalCalls,
    sessions: seenSessions.size,
    providerTotals,
  };
}

function resolveRenderInput(inputPath) {
  const resolved = path.resolve(inputPath);
  if (!existsSync(resolved)) {
    throw new Error(`Input path does not exist: ${resolved}`);
  }

  const stats = statSync(resolved);
  if (stats.isDirectory()) {
    const directJson = readdirSync(resolved).filter(
      (name) => name.endsWith('.json') && !name.startsWith('.') && name !== 'ai-usage.json',
    );
    if (directJson.length > 0) {
      return { mode: 'shards-dir', path: resolved };
    }

    const nestedMachines = path.join(resolved, 'machines');
    if (existsSync(nestedMachines) && statSync(nestedMachines).isDirectory()) {
      return { mode: 'shards-dir', path: nestedMachines };
    }

    const nestedLedger = path.join(resolved, 'ai-usage.json');
    if (existsSync(nestedLedger) && statSync(nestedLedger).isFile()) {
      return { mode: 'ledger-file', path: nestedLedger };
    }

    return { mode: 'shards-dir', path: resolved };
  }

  const raw = JSON.parse(readFileSync(resolved, 'utf8'));
  if (raw && typeof raw === 'object' && 'machineId' in raw && 'days' in raw) {
    return { mode: 'shard-file', path: resolved, data: raw };
  }
  return { mode: 'ledger-file', path: resolved, data: raw };
}

function buildWorkflowYaml({ outDir, branch, weeks }) {
  const cleanOut = outDir.replace(/^\.\/+/, '').replace(/\/+$/, '') || '.';
  const machinesDir = cleanOut === '.' ? 'machines' : `${cleanOut}/machines`;
  const ledgerPath = cleanOut === '.' ? 'ai-usage.json' : `${cleanOut}/ai-usage.json`;
  const lightSvg = cleanOut === '.' ? 'ai-usage-light.svg' : `${cleanOut}/ai-usage-light.svg`;
  const darkSvg = cleanOut === '.' ? 'ai-usage-dark.svg' : `${cleanOut}/ai-usage-dark.svg`;

  return [
    'name: Update tokenheat graph',
    '',
    'on:',
    '  push:',
    `    branches: [${branch}]`,
    '    paths:',
    `      - '${machinesDir}/*.json'`,
    '  # Re-render daily so the streak and the grid stay current between syncs.',
    '  schedule:',
    "    - cron: '17 6 * * *'",
    '  workflow_dispatch:',
    '',
    'permissions:',
    '  contents: write',
    '',
    'jobs:',
    '  render:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '',
    '      - name: Render tokenheat SVGs and ledger',
    '        uses: sunnybharne/tokenheat@main',
    '        with:',
    `          data-dir: ${machinesDir}`,
    `          output-dir: ${cleanOut}`,
    '          readme-path: README.md',
    `          weeks: '${weeks}'`,
    '',
    '      - name: Commit updated graph',
    '        run: |',
    '          git config user.name "github-actions[bot]"',
    '          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"',
    `          git add "${ledgerPath}" "${lightSvg}" "${darkSvg}" README.md`,
    '          git diff --cached --quiet || git commit -m "chore(tokenheat): update AI token heatmap"',
    '          git push',
    '',
  ].join('\n');
}

function buildAutomationSnippets({ outDir }) {
  const cleanOut = outDir.replace(/^\.\/+/, '').replace(/\/+$/, '') || 'tokenheat';
  const launchdPlist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>com.tokenheat.sync</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>/bin/zsh</string>',
    '    <string>-lc</string>',
    `    <string>cd "$HOME/path/to/profile-repo" &amp;&amp; npx --yes tokenheat scan --out ${cleanOut} --readme README.md &amp;&amp; git add ${cleanOut} README.md &amp;&amp; (git diff --cached --quiet || (git commit -m "chore(tokenheat): daily sync" &amp;&amp; git push))</string>`,
    '  </array>',
    '  <key>StartCalendarInterval</key>',
    '  <dict>',
    '    <key>Hour</key>',
    '    <integer>22</integer>',
    '    <key>Minute</key>',
    '    <integer>0</integer>',
    '  </dict>',
    '  <key>StandardOutPath</key>',
    '  <string>/tmp/tokenheat-sync.log</string>',
    '  <key>StandardErrorPath</key>',
    '  <string>/tmp/tokenheat-sync.err.log</string>',
    '</dict>',
    '</plist>',
  ].join('\n');

  const cronLine = `0 22 * * * cd "$HOME/path/to/profile-repo" && npx --yes tokenheat scan --out ${cleanOut} --readme README.md && git add ${cleanOut} README.md && (git diff --cached --quiet || (git commit -m "chore(tokenheat): daily sync" && git push))`;

  return { launchdPlist, cronLine };
}

function printMainHelp(stdout) {
  stdout.write(
    [
      `tokenheat v${PARSER_VERSION} — GitHub-style daily AI token contribution graph`,
      '',
      'Usage:',
      '  tokenheat <command> [options]',
      '',
      'Commands:',
      '  scan      Scan local Codex, Claude & Antigravity logs, merge shard, and render SVGs',
      '  render    Merge machine shards or read ai-usage.json and render light/dark SVGs',
      '  audit     Print exact sanitized machine shard JSON + run automated privacy checks',
      '  doctor    Verify Node version, local provider directories, and Claude retention config',
      '  init      Scaffold GitHub Actions workflow, README markers, and sync snippets',
      '',
      'Global options:',
      '  -h, --help      Show help (or `tokenheat <command> --help`)',
      '  -v, --version   Print version',
      '',
    ].join('\n'),
  );
}

function printCommandHelp(command, stdout) {
  const helpMap = {
    scan: [
      'Usage: tokenheat scan [options]',
      '',
      'Scans local Codex, Claude, and Antigravity telemetry, monotonically merges this',
      'machine shard into machines/<machineId>.json, merges all shards into ai-usage.json,',
      'and renders ai-usage-light.svg + ai-usage-dark.svg.',
      '',
      'Options:',
      '  -o, --out <dir>           Output root directory (default: "tokenheat")',
      '      --machines-dir <dir>  Directory for machine shard JSONs (default: "<out>/machines")',
      '      --ledger <path>       Output path for merged ai-usage.json (default: "<out>/ai-usage.json")',
      '      --svg-dir <dir>       Output directory for light/dark SVGs (default: "<out>")',
      '      --weeks <52|26>       Heatmap span in weeks (default: 52, the last 12 months)',
      '      --year <YYYY>         Optional calendar year to render (e.g. 2026)',
      '      --readme <path>       Update <!-- TOKENHEAT:START/END --> in target README.md',
      '      --link <url>          Wrap README heatmap in a link URL',
      '      --title <text>        Custom SVG header title',
      '      --badge <text>        Custom SVG header badge',
      '      --scope-note <text>   Custom scopeNote stored in ai-usage.json',
      '      --salt <string>       Optional hash salt (default: TOKENHEAT_SALT env or "")',
      '      --timezone <iana>     Timezone for day bucketing (default: local timezone)',
      '      --machine-id <id>     Override machineId (must match m_<10 lowercase hex>)',
      '      --no-svg              Skip SVG rendering (write shard + ledger only)',
      '      --json                Output machine-readable JSON summary to stdout',
      '  -h, --help                Show help',
      '',
    ].join('\n'),
    render: [
      'Usage: tokenheat render --input <ai-usage.json|machines-dir> --out <dir> [options]',
      '',
      'Merges machine shards (when given a directory) or reads an existing ai-usage.json,',
      'generates ai-usage-light.svg and ai-usage-dark.svg, and optionally updates README.md.',
      '',
      'Options:',
      '  -i, --input <path>        Path to ai-usage.json or machines/ directory (required)',
      '  -o, --out <dir>           Output directory for SVGs (and default ledger) (default: ".")',
      '      --ledger <path>       Explicit output path for merged ai-usage.json',
      '      --weeks <52|26>       Heatmap span in weeks (default: 52, the last 12 months)',
      '      --year <YYYY>         Optional calendar year to render (e.g. 2026)',
      '      --readme <path>       Update <!-- TOKENHEAT:START/END --> in target README.md',
      '      --link <url>          Wrap README heatmap in a link URL',
      '      --title <text>        Custom SVG header title',
      '      --badge <text>        Custom SVG header badge',
      '      --scope-note <text>   Custom scopeNote when merging shards',
      '      --json                Output machine-readable JSON summary to stdout',
      '  -h, --help                Show help',
      '',
    ].join('\n'),
    audit: [
      'Usage: tokenheat audit [options]',
      '',
      'Prints the exact sanitized JSON shard to stdout and runs automated privacy checks',
      'asserting zero filesystem paths, prompts, hostnames, usernames, or secrets.',
      '',
      'Options:',
      '      --file <path>         Audit an existing shard or ledger JSON file instead of scanning',
      '      --salt <string>       Optional hash salt (default: TOKENHEAT_SALT env or "")',
      '      --timezone <iana>     Timezone for day bucketing (default: local timezone)',
      '      --machine-id <id>     Override machineId (must match m_<10 lowercase hex>)',
      '      --quiet               Only print JSON to stdout (omit stderr report)',
      '  -h, --help                Show help',
      '',
    ].join('\n'),
    doctor: [
      'Usage: tokenheat doctor [options]',
      '',
      'Checks Node.js runtime capabilities, local Codex/Claude/Antigravity paths,',
      'and warns if Claude Code cleanupPeriodDays is unset or <= 30.',
      '',
      'Options:',
      '      --json                Print diagnostic report as JSON',
      '  -h, --help                Show help',
      '',
    ].join('\n'),
    init: [
      'Usage: tokenheat init [options]',
      '',
      'Scaffolds .github/workflows/tokenheat.yml, inserts TOKENHEAT markers into README.md,',
      'and prints optional macOS launchd and cron daily sync snippets.',
      '',
      'Options:',
      '      --repo <path>         Target repository directory (default: ".")',
      '  -o, --out <dir>           Subdirectory inside repo for shards & SVGs (default: "tokenheat")',
      '      --weeks <52|26>       Heatmap span in weeks (default: 52)',
      '      --branch <name>       Default branch for workflow trigger (default: "main")',
      '      --force               Overwrite existing .github/workflows/tokenheat.yml',
      '  -h, --help                Show help',
      '',
    ].join('\n'),
  };

  if (helpMap[command]) {
    stdout.write(helpMap[command]);
    return 0;
  }
  printMainHelp(stdout);
  return 0;
}

async function handleScan(args, io) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      out: { type: 'string', short: 'o' },
      'machines-dir': { type: 'string' },
      ledger: { type: 'string' },
      'svg-dir': { type: 'string' },
      weeks: { type: 'string' },
      year: { type: 'string' },
      readme: { type: 'string' },
      link: { type: 'string' },
      title: { type: 'string' },
      badge: { type: 'string' },
      'scope-note': { type: 'string' },
      salt: { type: 'string' },
      timezone: { type: 'string' },
      'machine-id': { type: 'string' },
      'no-svg': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) return printCommandHelp('scan', io.stdout);

  const weeks = parseWeeks(values.weeks, 52);
  const year = parseYear(values.year);
  const outRoot = path.resolve(values.out || 'tokenheat');
  const machinesDir = path.resolve(values['machines-dir'] || path.join(outRoot, 'machines'));
  const ledgerPath = path.resolve(values.ledger || path.join(outRoot, 'ai-usage.json'));
  const svgDir = path.resolve(values['svg-dir'] || outRoot);
  const salt = values.salt ?? process.env.TOKENHEAT_SALT ?? '';
  const timezone = values.timezone || getDefaultTimezone();
  const machineIdOverride = values['machine-id'];

  if (machineIdOverride && !isValidMachineId(machineIdOverride)) {
    throw new Error(`Invalid --machine-id "${machineIdOverride}": expected m_<10 lowercase hex>`);
  }

  const parsers = await loadParsersModule();
  if (typeof parsers.scanAllLocal !== 'function') {
    throw new Error('src/parsers/index.mjs does not export scanAllLocal()');
  }

  const rawFreshShard = await parsers.scanAllLocal({
    salt,
    timezone,
    ...(process.env.CODEX_HOME ? { codexDir: path.resolve(process.env.CODEX_HOME) } : {}),
    ...(machineIdOverride ? { machineId: machineIdOverride } : {}),
  });

  const freshShard = sanitizeMachineShard(
    machineIdOverride ? { ...rawFreshShard, machineId: machineIdOverride } : rawFreshShard,
  );

  mkdirSync(machinesDir, { recursive: true });
  const shardPath = path.join(machinesDir, `${freshShard.machineId}.json`);

  let existingShard = null;
  if (existsSync(shardPath)) {
    existingShard = JSON.parse(readFileSync(shardPath, 'utf8'));
  }

  const finalShard = existingShard ? mergeMonotonic(existingShard, freshShard) : freshShard;
  const serializedShard = serializeShard(finalShard);

  const shardAudit = runPrivacyAudit(finalShard, serializedShard, { kind: 'shard' });
  if (!shardAudit.ok) {
    throw new Error(
      `Aborted write — privacy check failed on shard:\n- ${shardAudit.violations.join('\n- ')}`,
    );
  }

  writeFileSync(shardPath, serializedShard, 'utf8');

  const allShards = loadShardsFromDir(machinesDir);
  const ledger = mergeShards(allShards, {
    weeks,
    ...(values['scope-note'] ? { scopeNote: values['scope-note'] } : {}),
  });

  const serializedLedger = serializeLedger(ledger);
  const ledgerAudit = runPrivacyAudit(ledger, serializedLedger, { kind: 'ledger' });
  if (!ledgerAudit.ok) {
    throw new Error(
      `Aborted write — privacy check failed on merged ledger:\n- ${ledgerAudit.violations.join('\n- ')}`,
    );
  }

  mkdirSync(path.dirname(ledgerPath), { recursive: true });
  writeFileSync(ledgerPath, serializedLedger, 'utf8');

  let lightSvgPath = null;
  let darkSvgPath = null;
  if (!values['no-svg']) {
    const renderer = await loadRendererModule();
    if (typeof renderer.renderHeatmapSvg !== 'function') {
      throw new Error('src/svg/render.mjs does not export renderHeatmapSvg()');
    }
    mkdirSync(svgDir, { recursive: true });
    const renderBaseOpts = {
      weeks,
      ...(year !== undefined ? { year } : {}),
      ...(values.title ? { title: values.title } : {}),
      ...(values.badge ? { badge: values.badge } : {}),
    };
    const lightSvg = renderer.renderHeatmapSvg(ledger, { ...renderBaseOpts, theme: 'light' });
    const darkSvg = renderer.renderHeatmapSvg(ledger, { ...renderBaseOpts, theme: 'dark' });

    lightSvgPath = path.join(svgDir, 'ai-usage-light.svg');
    darkSvgPath = path.join(svgDir, 'ai-usage-dark.svg');
    writeFileSync(lightSvgPath, lightSvg, 'utf8');
    writeFileSync(darkSvgPath, darkSvg, 'utf8');
  }

  let readmeUpdated = false;
  if (values.readme) {
    if (!lightSvgPath || !darkSvgPath) {
      throw new Error('Cannot use --readme together with --no-svg');
    }
    const res = updateReadmeWithHeatmap(values.readme, ledger, {
      lightSvgPath,
      darkSvgPath,
      linkUrl: values.link,
    });
    readmeUpdated = res.updated;
  }

  const summary = {
    machineId: finalShard.machineId,
    shardPath,
    ledgerPath,
    lightSvgPath,
    darkSvgPath,
    readmePath: values.readme ? path.resolve(values.readme) : null,
    readmeUpdated,
    machines: ledger.machines,
    totalTokens: ledger.totals.totalTokens,
    activeDays: ledger.totals.activeDays,
    longestStreakDays: ledger.totals.longestStreakDays,
    providers: {
      codex: ledger.providers.codex.totalTokens,
      claude: ledger.providers.claude.totalTokens,
      antigravity: ledger.providers.antigravity.totalTokens,
    },
  };

  if (values.json) {
    io.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }

  const lines = [
    `tokenheat scan complete (${pluralize(ledger.machines, 'machine')})`,
    `  Total:  ${formatCompactTokens(ledger.totals.totalTokens)} tokens across ${pluralize(ledger.totals.activeDays, 'active day')} (longest streak: ${ledger.totals.longestStreakDays}d)`,
    `  Split:  Codex ${formatCompactTokens(ledger.providers.codex.totalTokens)} · Claude ${formatCompactTokens(ledger.providers.claude.totalTokens)} · Antigravity ${formatCompactTokens(ledger.providers.antigravity.totalTokens)}`,
    `  Shard:  ${formatDisplayPath(shardPath)}${existingShard ? ' (monotonically merged)' : ''}`,
    `  Ledger: ${formatDisplayPath(ledgerPath)}`,
  ];
  if (lightSvgPath && darkSvgPath) {
    lines.push(`  SVGs:   ${formatDisplayPath(lightSvgPath)}, ${formatDisplayPath(darkSvgPath)}`);
  }
  if (values.readme) {
    lines.push(
      `  README: ${formatDisplayPath(values.readme)} (${readmeUpdated ? 'updated' : 'already up to date'})`,
    );
  }
  io.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function handleRender(args, io) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      input: { type: 'string', short: 'i' },
      out: { type: 'string', short: 'o' },
      ledger: { type: 'string' },
      weeks: { type: 'string' },
      year: { type: 'string' },
      readme: { type: 'string' },
      link: { type: 'string' },
      title: { type: 'string' },
      badge: { type: 'string' },
      'scope-note': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) return printCommandHelp('render', io.stdout);
  if (!values.input) {
    throw new Error('Missing required option: --input <ai-usage.json|machines-dir>');
  }

  const weeks = parseWeeks(values.weeks, 52);
  const year = parseYear(values.year);
  const outDir = path.resolve(values.out || '.');
  const resolvedInput = resolveRenderInput(values.input);

  let ledger;
  let ledgerOutPath = null;

  if (resolvedInput.mode === 'shards-dir') {
    const shards = loadShardsFromDir(resolvedInput.path);
    ledger = mergeShards(shards, {
      weeks,
      ...(values['scope-note'] ? { scopeNote: values['scope-note'] } : {}),
    });
    ledgerOutPath = path.resolve(values.ledger || path.join(outDir, 'ai-usage.json'));
  } else if (resolvedInput.mode === 'shard-file') {
    const check = validateMachineShard(resolvedInput.data);
    if (!check.ok) {
      throw new Error(`Invalid input shard:\n- ${check.errors.join('\n- ')}`);
    }
    ledger = mergeShards([resolvedInput.data], {
      weeks,
      ...(values['scope-note'] ? { scopeNote: values['scope-note'] } : {}),
    });
    ledgerOutPath = path.resolve(values.ledger || path.join(outDir, 'ai-usage.json'));
  } else {
    const rawLedger = resolvedInput.data ?? JSON.parse(readFileSync(resolvedInput.path, 'utf8'));
    const check = validateMergedLedger(rawLedger);
    if (!check.ok) {
      throw new Error(`Invalid input ledger:\n- ${check.errors.join('\n- ')}`);
    }
    ledger = rawLedger;
    if (values.ledger) {
      ledgerOutPath = path.resolve(values.ledger);
    }
  }

  if (ledgerOutPath) {
    const serializedLedger = serializeLedger(ledger);
    const ledgerAudit = runPrivacyAudit(ledger, serializedLedger, { kind: 'ledger' });
    if (!ledgerAudit.ok) {
      throw new Error(
        `Aborted write — privacy check failed on ledger:\n- ${ledgerAudit.violations.join('\n- ')}`,
      );
    }
    mkdirSync(path.dirname(ledgerOutPath), { recursive: true });
    writeFileSync(ledgerOutPath, serializedLedger, 'utf8');
  }

  const renderer = await loadRendererModule();
  if (typeof renderer.renderHeatmapSvg !== 'function') {
    throw new Error('src/svg/render.mjs does not export renderHeatmapSvg()');
  }

  mkdirSync(outDir, { recursive: true });
  const renderBaseOpts = {
    weeks,
    ...(year !== undefined ? { year } : {}),
    ...(values.title ? { title: values.title } : {}),
    ...(values.badge ? { badge: values.badge } : {}),
  };

  const lightSvg = renderer.renderHeatmapSvg(ledger, { ...renderBaseOpts, theme: 'light' });
  const darkSvg = renderer.renderHeatmapSvg(ledger, { ...renderBaseOpts, theme: 'dark' });

  const lightSvgPath = path.join(outDir, 'ai-usage-light.svg');
  const darkSvgPath = path.join(outDir, 'ai-usage-dark.svg');
  writeFileSync(lightSvgPath, lightSvg, 'utf8');
  writeFileSync(darkSvgPath, darkSvg, 'utf8');

  let readmeUpdated = false;
  if (values.readme) {
    const res = updateReadmeWithHeatmap(values.readme, ledger, {
      lightSvgPath,
      darkSvgPath,
      linkUrl: values.link,
    });
    readmeUpdated = res.updated;
  }

  const summary = {
    inputMode: resolvedInput.mode,
    ledgerPath: ledgerOutPath || resolvedInput.path,
    lightSvgPath,
    darkSvgPath,
    readmePath: values.readme ? path.resolve(values.readme) : null,
    readmeUpdated,
    weeks,
    totalTokens: ledger.totals.totalTokens,
    activeDays: ledger.totals.activeDays,
  };

  if (values.json) {
    io.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }

  const lines = [
    `tokenheat render complete (${weeks}w, ${formatCompactTokens(ledger.totals.totalTokens)} tokens across ${pluralize(ledger.totals.activeDays, 'active day')})`,
  ];
  if (ledgerOutPath) {
    lines.push(`  Ledger: ${formatDisplayPath(ledgerOutPath)}`);
  }
  lines.push(`  SVGs:   ${formatDisplayPath(lightSvgPath)}, ${formatDisplayPath(darkSvgPath)}`);
  if (values.readme) {
    lines.push(
      `  README: ${formatDisplayPath(values.readme)} (${readmeUpdated ? 'updated' : 'already up to date'})`,
    );
  }
  io.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function handleAudit(args, io) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      file: { type: 'string' },
      salt: { type: 'string' },
      timezone: { type: 'string' },
      'machine-id': { type: 'string' },
      quiet: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) return printCommandHelp('audit', io.stdout);

  const machineIdOverride = values['machine-id'];
  if (machineIdOverride && !isValidMachineId(machineIdOverride)) {
    throw new Error(`Invalid --machine-id "${machineIdOverride}": expected m_<10 lowercase hex>`);
  }

  let payload;
  let kind;
  let jsonText;

  if (values.file) {
    const resolved = path.resolve(values.file);
    if (!existsSync(resolved)) {
      throw new Error(`Audit file not found: ${resolved}`);
    }
    payload = JSON.parse(readFileSync(resolved, 'utf8'));
    kind = payload && typeof payload === 'object' && 'machineId' in payload ? 'shard' : 'ledger';
    jsonText = `${JSON.stringify(payload, null, 2)}\n`;
  } else {
    const parsers = await loadParsersModule();
    if (typeof parsers.scanAllLocal !== 'function') {
      throw new Error('src/parsers/index.mjs does not export scanAllLocal()');
    }
    const salt = values.salt ?? process.env.TOKENHEAT_SALT ?? '';
    const timezone = values.timezone || getDefaultTimezone();
    const rawShard = await parsers.scanAllLocal({
      salt,
      timezone,
      ...(process.env.CODEX_HOME ? { codexDir: path.resolve(process.env.CODEX_HOME) } : {}),
      ...(machineIdOverride ? { machineId: machineIdOverride } : {}),
    });
    payload = sanitizeMachineShard(
      machineIdOverride ? { ...rawShard, machineId: machineIdOverride } : rawShard,
    );
    kind = 'shard';
    jsonText = serializeShard(payload);
  }

  const audit = runPrivacyAudit(payload, jsonText, { kind });

  // Emit exact sanitized JSON to stdout so piping (`tokenheat audit | jq .`) works cleanly.
  io.stdout.write(jsonText);

  if (!values.quiet) {
    const lines = [
      '',
      `tokenheat privacy audit (${audit.kind}): ${audit.ok ? 'PASS' : 'FAIL'}`,
    ];
    for (const check of audit.checks) {
      lines.push(`  [${check.ok ? 'PASS' : 'FAIL'}] ${check.name}: ${check.detail}`);
    }
    if (kind === 'shard' && payload && typeof payload === 'object' && payload.days) {
      const counts = summarizeShardCounts(payload);
      lines.push(
        `  Summary: machineId=${payload.machineId} · ${counts.days} days · ${formatCompactTokens(counts.totalTokens)} tokens (${counts.sessions} hashed sessions)`,
      );
      lines.push(
        `  Split:   Codex ${formatCompactTokens(counts.providerTotals.codex)} · Claude ${formatCompactTokens(counts.providerTotals.claude)} · Antigravity ${formatCompactTokens(counts.providerTotals.antigravity)}`,
      );
    }
    if (!audit.ok) {
      lines.push('  Violations:');
      for (const v of audit.violations) {
        lines.push(`    - ${v}`);
      }
    }
    io.stderr.write(`${lines.join('\n')}\n`);
  }

  return audit.ok ? 0 : 1;
}

async function handleDoctor(args, io) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) return printCommandHelp('doctor', io.stdout);

  const home = os.homedir();
  const nodeVersion = process.version;
  const nodeOk = compareSemver(parseSemverTuple(nodeVersion), MIN_NODE_VERSION) >= 0;

  let sqliteOk = false;
  try {
    const mod = await import('node:sqlite');
    sqliteOk = typeof mod.DatabaseSync === 'function';
  } catch {
    sqliteOk = false;
  }

  const zstdOk = typeof zlib.zstdDecompressSync === 'function';

  // Codex paths
  const codexHome = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(home, '.codex');
  const codexSessionsDir = path.join(codexHome, 'sessions');
  const codexArchivedDir = path.join(codexHome, 'archived_sessions');
  const codexStateDb = path.join(codexHome, 'state_5.sqlite');
  const piSessionsDir = path.join(home, '.pi', 'agent', 'sessions');

  const codexPresent = existsSync(codexHome);
  const codexSessionFiles = countFilesRecursive(
    codexSessionsDir,
    (name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst'),
  );
  const codexArchivedFiles = countFilesRecursive(
    codexArchivedDir,
    (name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst'),
  );
  const codexStateDbPresent = existsSync(codexStateDb);
  const piSessionFiles = countFilesRecursive(piSessionsDir, (name) => name.endsWith('.jsonl'));

  // Claude paths & cleanupPeriodDays check
  const claudeHome = path.join(home, '.claude');
  const claudeProjectsDir = path.join(claudeHome, 'projects');
  const claudeSettingsPath = path.join(claudeHome, 'settings.json');
  const coworkDir = path.join(
    home,
    'Library',
    'Application Support',
    'Claude',
    'local-agent-mode-sessions',
  );

  const claudePresent = existsSync(claudeHome);
  const claudeProjectFiles = countFilesRecursive(claudeProjectsDir, (name) =>
    name.endsWith('.jsonl'),
  );
  const coworkFiles = countFilesRecursive(
    coworkDir,
    (name) => name.endsWith('.jsonl') && name !== 'audit.jsonl',
  );

  let cleanupPeriodDays = null;
  let claudeSettingsReadable = false;
  let claudeRetentionStatus = 'info';
  let claudeRetentionMessage = '~/.claude not found';

  if (claudePresent) {
    if (existsSync(claudeSettingsPath)) {
      try {
        const parsed = JSON.parse(readFileSync(claudeSettingsPath, 'utf8'));
        claudeSettingsReadable = true;
        if (typeof parsed.cleanupPeriodDays === 'number' && Number.isFinite(parsed.cleanupPeriodDays)) {
          cleanupPeriodDays = parsed.cleanupPeriodDays;
        }
      } catch {
        claudeSettingsReadable = false;
      }
    }

    if (cleanupPeriodDays === null) {
      claudeRetentionStatus = 'warn';
      claudeRetentionMessage =
        'cleanupPeriodDays is unset in ~/.claude/settings.json (Claude Code defaults to 30-day transcript deletion!). Set "cleanupPeriodDays": 99999 or run "tokenheat scan" regularly so monotonic merges preserve older days.';
    } else if (cleanupPeriodDays <= 30) {
      claudeRetentionStatus = 'warn';
      claudeRetentionMessage = `cleanupPeriodDays is ${cleanupPeriodDays} days in ~/.claude/settings.json (transcripts older than ${cleanupPeriodDays} days are auto-deleted!). Increase it (e.g. 99999) or run "tokenheat scan" regularly.`;
    } else {
      claudeRetentionStatus = 'ok';
      claudeRetentionMessage = `cleanupPeriodDays = ${cleanupPeriodDays} days`;
    }
  }

  // Antigravity paths
  const agyHome = path.join(home, '.gemini', 'antigravity');
  const agyConvDir = path.join(agyHome, 'conversations');
  const agyCliConvDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');

  const agyPresent = existsSync(agyHome) || existsSync(agyCliConvDir);
  const agyDbFiles = countFilesRecursive(agyConvDir, (name) => name.endsWith('.db'));
  const agyCliDbFiles = countFilesRecursive(agyCliConvDir, (name) => name.endsWith('.db'));

  const warnings = [];
  const failures = [];

  if (!nodeOk) failures.push(`Node.js ${nodeVersion} is below minimum >=22.15.0`);
  if (!sqliteOk) failures.push('Built-in node:sqlite (DatabaseSync) is unavailable');
  if (!zstdOk) warnings.push('Built-in zlib.zstdDecompressSync is unavailable (.jsonl.zst archives will be skipped)');
  if (claudeRetentionStatus === 'warn') warnings.push(claudeRetentionMessage);

  const detectedProviders = [
    codexPresent || piSessionFiles > 0 ? 'codex' : null,
    claudePresent || coworkFiles > 0 ? 'claude' : null,
    agyPresent ? 'antigravity' : null,
  ].filter(Boolean);

  const report = {
    ok: failures.length === 0,
    runtime: {
      nodeVersion,
      nodeOk,
      sqliteOk,
      zstdOk,
    },
    providers: {
      codex: {
        present: codexPresent,
        path: '~/.codex',
        sessionFiles: codexSessionFiles,
        archivedFiles: codexArchivedFiles,
        stateDbPresent: codexStateDbPresent,
        piSessionFiles,
      },
      claude: {
        present: claudePresent,
        path: '~/.claude',
        projectFiles: claudeProjectFiles,
        coworkFiles,
        settingsReadable: claudeSettingsReadable,
        cleanupPeriodDays,
        retentionStatus: claudeRetentionStatus,
        retentionMessage: claudeRetentionMessage,
      },
      antigravity: {
        present: agyPresent,
        path: '~/.gemini/antigravity',
        conversationDbs: agyDbFiles,
        cliConversationDbs: agyCliDbFiles,
      },
    },
    detectedProviders,
    warnings,
    failures,
  };

  if (values.json) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return failures.length === 0 ? 0 : 1;
  }

  const lines = [
    `tokenheat doctor (v${PARSER_VERSION})`,
    '',
    'Runtime:',
    `  [${nodeOk ? 'OK' : 'FAIL'}] Node.js ${nodeVersion} (requires >=22.15.0)`,
    `  [${sqliteOk ? 'OK' : 'FAIL'}] Built-in node:sqlite (DatabaseSync)`,
    `  [${zstdOk ? 'OK' : 'WARN'}] Built-in zlib.zstdDecompressSync (.jsonl.zst support)`,
    '',
    'Local telemetry sources:',
    codexPresent
      ? `  [OK]   Codex (~/.codex): ${pluralize(codexSessionFiles, 'session file')}, ${codexArchivedFiles} archived, state_5.sqlite ${codexStateDbPresent ? 'present (fork dedup enabled)' : 'missing'}${piSessionFiles > 0 ? `, +${pluralize(piSessionFiles, '~/.pi session')}` : ''}`
      : `  [INFO] Codex (~/.codex): not found${piSessionFiles > 0 ? ` (${pluralize(piSessionFiles, '~/.pi session')} found)` : ''}`,
    claudePresent
      ? `  [OK]   Claude (~/.claude): ${pluralize(claudeProjectFiles, 'project JSONL file')}${coworkFiles > 0 ? `, +${pluralize(coworkFiles, 'Cowork JSONL file')}` : ''}`
      : `  [INFO] Claude (~/.claude): not found${coworkFiles > 0 ? ` (${pluralize(coworkFiles, 'Cowork JSONL file')} found)` : ''}`,
  ];

  if (claudePresent) {
    const tag =
      claudeRetentionStatus === 'warn' ? 'WARN' : claudeRetentionStatus === 'ok' ? 'OK' : 'INFO';
    lines.push(`  [${tag}]${tag.length === 2 ? '  ' : ''} Claude retention: ${claudeRetentionMessage}`);
  }

  lines.push(
    agyPresent
      ? `  [OK]   Antigravity (~/.gemini/antigravity): ${pluralize(agyDbFiles, 'conversation DB')}${agyCliDbFiles > 0 ? `, +${pluralize(agyCliDbFiles, 'CLI DB')}` : ''}`
      : '  [INFO] Antigravity (~/.gemini/antigravity): not found',
  );

  lines.push('');
  lines.push(
    `Summary: ${detectedProviders.length}/3 providers detected · ${warnings.length} warning(s) · ${failures.length} failure(s)`,
  );

  io.stdout.write(`${lines.join('\n')}\n`);
  return failures.length === 0 ? 0 : 1;
}

async function handleInit(args, io) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      repo: { type: 'string' },
      out: { type: 'string', short: 'o' },
      weeks: { type: 'string' },
      branch: { type: 'string' },
      force: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) return printCommandHelp('init', io.stdout);

  const weeks = parseWeeks(values.weeks, 52);
  const repoDir = path.resolve(values.repo || '.');
  const outRel = (values.out || 'tokenheat').replace(/^\.\/+/, '').replace(/\/+$/, '') || 'tokenheat';
  const branch = values.branch || 'main';

  if (!existsSync(repoDir)) {
    throw new Error(`Target repository directory does not exist: ${repoDir}`);
  }

  // 1. Scaffold .github/workflows/tokenheat.yml
  const workflowDir = path.join(repoDir, '.github', 'workflows');
  const workflowPath = path.join(workflowDir, 'tokenheat.yml');
  let workflowStatus = 'created';

  mkdirSync(workflowDir, { recursive: true });
  if (existsSync(workflowPath) && !values.force) {
    workflowStatus = 'exists (use --force to overwrite)';
  } else {
    writeFileSync(workflowPath, buildWorkflowYaml({ outDir: outRel, branch, weeks }), 'utf8');
  }

  // 2. Ensure machines shard directory exists
  const machinesDir = path.join(repoDir, outRel, 'machines');
  mkdirSync(machinesDir, { recursive: true });
  const gitkeepPath = path.join(machinesDir, '.gitkeep');
  if (readdirSync(machinesDir).length === 0 && !existsSync(gitkeepPath)) {
    writeFileSync(gitkeepPath, '', 'utf8');
  }

  // 3. Insert TOKENHEAT markers into README.md
  const readmePath = path.join(repoDir, 'README.md');
  let readmeStatus = 'updated';
  const markerSection = [
    '### AI coding activity',
    '',
    README_START_MARKER,
    `<!-- Run \`npx tokenheat scan --out ${outRel} --readme README.md\` to generate your heatmap -->`,
    README_END_MARKER,
    '',
  ].join('\n');

  if (!existsSync(readmePath)) {
    writeFileSync(readmePath, `${markerSection}`, 'utf8');
    readmeStatus = 'created with TOKENHEAT markers';
  } else {
    const existingReadme = readFileSync(readmePath, 'utf8');
    if (existingReadme.includes(README_START_MARKER) && existingReadme.includes(README_END_MARKER)) {
      readmeStatus = 'already contains TOKENHEAT markers';
    } else {
      const sep = existingReadme.endsWith('\n\n')
        ? ''
        : existingReadme.endsWith('\n')
          ? '\n'
          : '\n\n';
      writeFileSync(readmePath, `${existingReadme}${sep}${markerSection}`, 'utf8');
      readmeStatus = 'appended TOKENHEAT markers';
    }
  }

  const { launchdPlist, cronLine } = buildAutomationSnippets({ outDir: outRel });

  const output = [
    `tokenheat init complete in ${formatDisplayPath(repoDir)}`,
    `  Workflow: ${formatDisplayPath(workflowPath, repoDir)} (${workflowStatus})`,
    `  Shards:   ${formatDisplayPath(machinesDir, repoDir)}/`,
    `  README:   README.md (${readmeStatus})`,
    '',
    'Next steps:',
    '  1. Preview exact sanitized JSON + privacy check:',
    '     npx tokenheat audit',
    '  2. Scan local logs, generate SVGs, and update README.md:',
    `     npx tokenheat scan --out ${outRel} --readme README.md`,
    '  3. Commit and push:',
    `     git add .github/workflows/tokenheat.yml ${outRel} README.md && git commit -m "feat: add tokenheat AI activity graph" && git push`,
    '',
    'Optional daily automation (macOS launchd — save to ~/Library/LaunchAgents/com.tokenheat.sync.plist):',
    '---',
    launchdPlist,
    '---',
    '',
    'Optional daily automation (crontab -e):',
    `  ${cronLine}`,
    '',
  ].join('\n');

  io.stdout.write(output);
  return 0;
}

/**
 * Main CLI entrypoint.
 *
 * @param {string[]} argv
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} [io]
 * @returns {Promise<number>}
 */
export async function runCli(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  const streams = {
    stdout: io.stdout || process.stdout,
    stderr: io.stderr || process.stderr,
  };

  if (!Array.isArray(argv) || argv.length === 0) {
    printMainHelp(streams.stdout);
    return 0;
  }

  const [first, ...rest] = argv;

  if (first === '-h' || first === '--help') {
    printMainHelp(streams.stdout);
    return 0;
  }
  if (first === '-v' || first === '--version') {
    streams.stdout.write(`${PARSER_VERSION}\n`);
    return 0;
  }
  if (first === 'help') {
    return printCommandHelp(rest[0], streams.stdout);
  }

  switch (first) {
    case 'scan':
      return handleScan(rest, streams);
    case 'render':
      return handleRender(rest, streams);
    case 'audit':
      return handleAudit(rest, streams);
    case 'doctor':
      return handleDoctor(rest, streams);
    case 'init':
      return handleInit(rest, streams);
    default:
      streams.stderr.write(`tokenheat: unknown command "${first}"\n\n`);
      printMainHelp(streams.stderr);
      return 1;
  }
}
