#!/usr/bin/env node
/**
 * Regenerates examples/ai-usage-{dark,light}.svg from deterministic demo data,
 * so the README preview can be rebuilt whenever the card design changes.
 *
 *   npm run examples            # writes into examples/
 *   node scripts/render-examples.mjs <dir>
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeShards } from '../src/merge.mjs';
import { renderHeatmapSvg } from '../src/svg/render.mjs';

const RENDER_DATE = '2026-12-18';
const FIRST_DAY = '2025-12-01';
const MS_PER_DAY = 86_400_000;

// Small seeded PRNG (mulberry32) so every run produces identical SVGs.
let seed = 20261218;
function rand() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function gauss() {
  let u = 0;
  let v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

let hashCounter = 0;
function nextSessionHash() {
  hashCounter += 7919;
  return (0x10000000 + hashCounter).toString(16).slice(-8);
}

function providerDay(total, cacheWriteShare = 0) {
  const output = Math.round(total * 0.012);
  const cacheWrite = Math.round(total * cacheWriteShare);
  const inputCached = Math.round(total * 0.9);
  const sessions = 1 + Math.floor(rand() * 4);
  return {
    inputUncached: total - output - cacheWrite - inputCached,
    inputCached,
    cacheWrite,
    output,
    thinking: Math.round(output * 0.3),
    total,
    calls: Math.max(1, Math.round(total / 140_000)),
    sessions,
    sessionHashes: Array.from({ length: sessions }, nextSessionHash),
  };
}

function buildDemoShard() {
  const start = Date.parse(`${FIRST_DAY}T00:00:00Z`);
  const end = Date.parse(`${RENDER_DATE}T00:00:00Z`);
  const spanDays = Math.round((end - start) / MS_PER_DAY);
  const days = {};

  for (let i = 0; i <= spanDays; i += 1) {
    const date = new Date(start + i * MS_PER_DAY);
    const iso = date.toISOString().slice(0, 10);
    const progress = i / spanDays;
    const weekday = date.getUTCDay();
    const weekend = weekday === 0 || weekday === 6;
    const onBreak =
      (iso >= '2025-12-24' && iso <= '2026-01-01') ||
      (iso >= '2026-08-03' && iso <= '2026-08-16');
    const finalStreak = i > spanDays - 12;
    const active = finalStreak || (!onBreak && rand() < (weekend ? 0.3 : 0.82));
    if (!active) continue;

    // Usage grows over the year (~12M to ~110M tokens on a typical weekday).
    const median = 12e6 * Math.exp(progress * 2.2);
    const total = Math.round(median * Math.exp(gauss() * 0.8) * (weekend ? 0.45 : 1));

    // Codex first, Claude growing through the year, Antigravity in the second half.
    const claudeShare = 0.08 + 0.3 * progress + (rand() - 0.5) * 0.1;
    const agShare = progress > 0.55 && rand() < 0.35 ? 0.05 + rand() * 0.2 : 0;
    const codexShare = Math.max(0.05, 1 - claudeShare - agShare);
    const norm = codexShare + claudeShare + agShare;
    const codex = Math.round((total * codexShare) / norm);
    const claude = Math.round((total * claudeShare) / norm);

    const entry = { codex: providerDay(codex), claude: providerDay(claude, 0.03) };
    if (agShare > 0) entry.antigravity = providerDay(total - codex - claude);
    days[iso] = entry;
  }

  return {
    schemaVersion: 1,
    parserVersion: '0.1.0',
    machineId: 'm_de30de30aa',
    sourceKind: 'local',
    timezone: 'UTC',
    updatedAt: `${RENDER_DATE}T09:30:00.000Z`,
    days,
  };
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.resolve(process.argv[2] ?? path.join(repoRoot, 'examples'));
mkdirSync(outDir, { recursive: true });

const ledger = mergeShards([buildDemoShard()], {
  updatedAt: `${RENDER_DATE}T09:30:00.000Z`,
  asOfDate: RENDER_DATE,
  weeks: 52,
});
ledger.scopeNote = 'Demo data';

for (const theme of ['dark', 'light']) {
  const file = path.join(outDir, `ai-usage-${theme}.svg`);
  writeFileSync(file, renderHeatmapSvg(ledger, { theme, now: RENDER_DATE }));
  console.log(`wrote ${path.relative(process.cwd(), file) || file}`);
}
