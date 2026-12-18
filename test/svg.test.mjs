import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  THEMES,
  computeLogThresholds,
  formatTokens,
  levelForValue,
  renderHeatmapSvg,
} from '../src/svg/render.mjs';
import { mergeShards } from '../src/merge.mjs';
import { TokenHeatElement } from '../web/token-heat.js';

/**
 * Strict well-formed XML validator for generated SVGs:
 * - Verifies balanced opening/closing tags and self-closing tags
 * - Verifies no unescaped ampersands or raw `<` inside text nodes
 * - Verifies properly quoted attribute syntax
 */
function assertValidSvgXml(svg) {
  assert.equal(typeof svg, 'string');
  const trimmed = svg.trim();
  assert.ok(
    trimmed.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'),
    'SVG must start with canonical <svg xmlns="..."> root',
  );
  assert.ok(trimmed.endsWith('</svg>'), 'SVG must end with </svg>');

  const withoutComments = trimmed.replace(/<!--[\s\S]*?-->/g, '');
  const stack = [];
  const tokenRe = /<(\/?)([A-Za-z_][\w:.-]*)([^<>]*?)(\/?)>|([^<>]+)/g;
  let match;
  let consumed = 0;

  while ((match = tokenRe.exec(withoutComments)) !== null) {
    assert.equal(
      match.index,
      consumed,
      `Malformed XML token near: ${withoutComments.slice(consumed, consumed + 60)}`,
    );
    consumed = tokenRe.lastIndex;

    const [, isClose, tagName, attrs, isSelfClose, textNode] = match;
    if (textNode !== undefined) {
      const strippedEntities = textNode.replace(
        /&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g,
        '',
      );
      assert.ok(
        !strippedEntities.includes('&'),
        `Unescaped "&" in XML text node: ${textNode}`,
      );
      continue;
    }

    if (isClose) {
      assert.equal(attrs.trim(), '', `Closing tag </${tagName}> must not have attributes`);
      assert.equal(isSelfClose, '', `Closing tag </${tagName}> must not be self-closing`);
      const top = stack.pop();
      assert.equal(top, tagName, `Mismatched XML closing tag: expected </${top}>, got </${tagName}>`);
      continue;
    }

    if (attrs.trim().length > 0) {
      const attrRe = /\s+([A-Za-z_][\w:.-]*)=(?:"([^"]*)"|'([^']*)')/g;
      let attrMatch;
      let attrPos = 0;
      const trimmedEnd = attrs.trimEnd();
      while ((attrMatch = attrRe.exec(trimmedEnd)) !== null) {
        assert.equal(
          attrMatch.index,
          attrPos,
          `Malformed attribute syntax on <${tagName}> near: ${trimmedEnd.slice(attrPos, attrPos + 40)}`,
        );
        attrPos = attrRe.lastIndex;
        const val = attrMatch[2] ?? attrMatch[3] ?? '';
        const cleaned = val.replace(
          /&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g,
          '',
        );
        assert.ok(
          !cleaned.includes('&'),
          `Unescaped "&" in attribute ${attrMatch[1]} on <${tagName}>: ${val}`,
        );
      }
      assert.equal(
        attrPos,
        trimmedEnd.length,
        `Unparsed trailing attributes on <${tagName}>: ${trimmedEnd.slice(attrPos)}`,
      );
    }

    if (!isSelfClose) {
      stack.push(tagName);
    }
  }

  assert.equal(consumed, withoutComments.length, 'SVG contains unparsed XML bytes');
  assert.deepEqual(stack, [], `Unclosed XML tags: ${stack.join(', ')}`);
}

/**
 * Verifies strict GitHub Camo safety (no scripts, event handler attributes, or external URLs).
 */
function assertCamoSafe(svg) {
  assert.ok(!/<script\b/i.test(svg), 'SVG must not contain <script> tags');
  assert.ok(!/<foreignObject\b/i.test(svg), 'SVG must not contain <foreignObject>');
  assert.ok(!/<image\b/i.test(svg), 'SVG must not contain <image>');
  assert.ok(!/@import\b/i.test(svg), 'SVG must not contain CSS @import');
  assert.ok(!/\bxlink:href\b/i.test(svg), 'SVG must not contain xlink:href');

  const openTagRe = /<[A-Za-z_][\w:.-]*\s+([^<>]*?)>/g;
  let tagMatch;
  while ((tagMatch = openTagRe.exec(svg)) !== null) {
    assert.ok(
      !/\bon[a-z]+\s*=/i.test(tagMatch[1]),
      `SVG tag must not contain inline event handler attributes: ${tagMatch[0]}`,
    );
  }

  const withoutXmlns = svg.replace('xmlns="http://www.w3.org/2000/svg"', '');
  assert.ok(
    !/https?:\/\//i.test(withoutXmlns),
    'SVG must not reference external http(s) URLs outside xmlns',
  );
  assert.ok(!/\bNaN\b/.test(svg), 'SVG must never contain NaN');
  assert.ok(!/\bInfinity\b/.test(svg), 'SVG must never contain Infinity');
  assert.ok(!/\bundefined\b/.test(svg), 'SVG must never contain undefined');
}

function makeSampleShard() {
  return {
    schemaVersion: 1,
    parserVersion: '0.1.0',
    machineId: 'm_a1b2c3d4e5',
    sourceKind: 'local',
    timezone: 'UTC',
    updatedAt: '2026-12-18T12:00:00.000Z',
    days: {
      '2026-07-14': {
        codex: {
          inputUncached: 200_000,
          inputCached: 7_300_000,
          cacheWrite: 0,
          output: 50_000,
          thinking: 12_000,
          total: 7_550_000,
          calls: 120,
          sessions: 2,
          sessionHashes: ['1111aaaa', '2222bbbb'],
        },
      },
      '2026-08-22': {
        codex: {
          inputUncached: 30_000_000,
          inputCached: 1_270_000_000,
          cacheWrite: 0,
          output: 12_000_000,
          thinking: 4_000_000,
          total: 1_312_000_000,
          calls: 4_500,
          sessions: 6,
          sessionHashes: ['3333cccc'],
        },
      },
      '2026-10-05': {
        codex: {
          inputUncached: 1_000_000,
          inputCached: 45_000_000,
          cacheWrite: 0,
          output: 500_000,
          thinking: 100_000,
          total: 46_500_000,
          calls: 420,
          sessions: 3,
          sessionHashes: ['4444dddd'],
        },
        claude: {
          inputUncached: 500_000,
          inputCached: 18_000_000,
          cacheWrite: 200_000,
          output: 300_000,
          thinking: 80_000,
          total: 19_000_000,
          calls: 150,
          sessions: 2,
          sessionHashes: ['5555eeee'],
        },
      },
      '2026-12-01': {
        claude: {
          inputUncached: 5_000_000,
          inputCached: 760_000_000,
          cacheWrite: 5_000_000,
          output: 5_000_000,
          thinking: 2_000_000,
          total: 775_000_000,
          calls: 2_800,
          sessions: 4,
          sessionHashes: ['6666ffff'],
        },
      },
      '2026-12-16': {
        codex: {
          inputUncached: 2_000_000,
          inputCached: 90_000_000,
          cacheWrite: 0,
          output: 1_000_000,
          thinking: 200_000,
          total: 93_000_000,
          calls: 610,
          sessions: 2,
          sessionHashes: ['7777aaaa'],
        },
        antigravity: {
          inputUncached: 8_000_000,
          inputCached: 112_000_000,
          cacheWrite: 0,
          output: 2_000_000,
          thinking: 900_000,
          total: 122_000_000,
          calls: 940,
          sessions: 3,
          sessionHashes: ['8888bbbb'],
        },
      },
      '2026-12-17': {
        antigravity: {
          inputUncached: 4_000_000,
          inputCached: 60_000_000,
          cacheWrite: 0,
          output: 1_000_000,
          thinking: 300_000,
          total: 65_000_000,
          calls: 480,
          sessions: 2,
          sessionHashes: ['9999cccc'],
        },
      },
      '2026-12-18': {
        codex: {
          inputUncached: 1_000_000,
          inputCached: 54_000_000,
          cacheWrite: 0,
          output: 400_000,
          thinking: 100_000,
          total: 55_400_000,
          calls: 310,
          sessions: 1,
          sessionHashes: ['aaaabbbb'],
        },
      },
    },
  };
}

const NOW = '2026-12-18';
const TILE_RE = /<rect x="(\d+(?:\.\d+)?)" y="(\d+(?:\.\d+)?)" width="(\d+)" height="(\d+)" rx="[\d.]+"(?: fill="([^"]+)")?><title>/g;

function tilesOf(svg) {
  return [...svg.matchAll(TILE_RE)];
}

function svgSize(svg) {
  return {
    width: Number(/<svg [^>]*width="(\d+)"/.exec(svg)[1]),
    height: Number(/<svg [^>]*height="(\d+)"/.exec(svg)[1]),
  };
}

function oneDayShard(date, provider, total, machineId = 'm_1234567890') {
  return {
    schemaVersion: 1,
    parserVersion: '0.1.0',
    machineId,
    sourceKind: 'local',
    timezone: 'UTC',
    updatedAt: `${date}T12:00:00.000Z`,
    days: {
      [date]: {
        [provider]: {
          inputUncached: total - Math.round(total * 0.9),
          inputCached: Math.round(total * 0.9),
          cacheWrite: 0,
          output: 0,
          thinking: 0,
          total,
          calls: 42,
          sessions: 1,
          sessionHashes: ['abcdef01'],
        },
      },
    },
  };
}

describe('renderHeatmapSvg', () => {
  const sampleLedger = mergeShards([makeSampleShard()], {
    updatedAt: '2026-12-18T12:00:00.000Z',
    asOfDate: '2026-12-18',
    weeks: 52,
  });

  it('renders heat-scaled dark and light cards with hero, tool mix, legend and stats', () => {
    const dark = renderHeatmapSvg(sampleLedger, { theme: 'dark', now: NOW });
    const light = renderHeatmapSvg(sampleLedger, { theme: 'light', now: NOW });

    assertValidSvgXml(dark);
    assertCamoSafe(dark);
    assertValidSvgXml(light);
    assertCamoSafe(light);
    assert.notEqual(dark, light);

    assert.deepEqual(svgSize(dark), svgSize(light));
    const { width, height } = svgSize(dark);
    assert.equal(width, 872);
    assert.ok(height >= 340 && height <= 400, `Unexpected card height ${height}`);

    assert.ok(dark.includes(`fill="${THEMES.dark.bg}"`));
    assert.ok(light.includes(`fill="${THEMES.light.bg}"`));
    // Heat scale, not GitHub's green contribution palette.
    assert.ok(dark.includes(`fill="${THEMES.dark.levels[4]}"`));
    assert.ok(light.includes(`fill="${THEMES.light.levels[4]}"`));
    for (const green of ['#39d353', '#26a641', '#216e39', '#30a14e']) {
      assert.ok(!dark.includes(green) && !light.includes(green), `Unexpected GitHub green ${green}`);
    }

    for (const svg of [dark, light]) {
      assert.ok(svg.includes('AI TOKEN ACTIVITY · LAST 12 MONTHS'));
      assert.ok(svg.includes('>tokens</tspan>'));
      assert.ok(svg.includes('7 active days'));
      assert.ok(svg.includes('Synced Dec 18, 2026'));
      assert.ok(svg.includes('>day streak<'));
      assert.ok(svg.includes('Longest streak'));
      assert.ok(svg.includes('Peak day · '));
      assert.ok(svg.includes('Best month · '));
      assert.ok(svg.includes('Busiest weekday'));
      assert.ok(svg.includes('>Tools<'));
      assert.ok(svg.includes('>Less<'));
      assert.ok(svg.includes('>More<'));
      for (const day of ['Mon', 'Wed', 'Fri']) assert.ok(svg.includes(`>${day}<`));
      // Motion is CSS only and respects reduced-motion preferences.
      assert.ok(svg.includes('<style>'));
      assert.ok(svg.includes('@keyframes th-rise'));
      assert.ok(svg.includes('prefers-reduced-motion'));
      assert.ok(svg.includes('class="th-today"'));
      assert.ok(svg.includes('class="th-flame"'));
    }
  });

  it('shows the live streak, keeps it for a day of grace, then resets it honestly', () => {
    const streakOf = (svg) =>
      Number(/text-anchor="end" font-size="36"[^>]*>(\d+)<\/text>/.exec(svg)[1]);

    // Dec 16, 17 and 18 are active in the sample.
    const today = renderHeatmapSvg(sampleLedger, { theme: 'dark', now: '2026-12-18' });
    const nextDay = renderHeatmapSvg(sampleLedger, { theme: 'dark', now: '2026-12-19' });
    const lapsed = renderHeatmapSvg(sampleLedger, { theme: 'dark', now: '2026-12-21' });

    assert.equal(streakOf(today), 3);
    assert.equal(streakOf(nextDay), 3);
    assert.equal(streakOf(lapsed), 0);
    assert.ok(lapsed.includes('day streak · last active Dec 18'));
    assert.ok(!lapsed.includes('class="th-flame"'), 'A dead streak must not flicker');
    assert.ok(today.includes('3 days</text>'), 'Longest streak in the stats row');
  });

  it('renders a rolling 53-column year, a compact 26-week card and calendar years', () => {
    const rolling = renderHeatmapSvg(sampleLedger, { theme: 'dark', now: NOW });
    const compact = renderHeatmapSvg(sampleLedger, { theme: 'dark', weeks: 26, now: NOW });
    const year2026 = renderHeatmapSvg(sampleLedger, { theme: 'dark', year: 2026, now: NOW });
    const year2025 = renderHeatmapSvg(sampleLedger, { theme: 'dark', year: 2025, now: NOW });

    for (const svg of [rolling, compact, year2026, year2025]) {
      assertValidSvgXml(svg);
      assertCamoSafe(svg);
    }

    // Fri Dec 18: 52 full weeks plus Sun..Fri of the current week.
    assert.equal(tilesOf(rolling).length, 52 * 7 + 6);
    assert.equal(Number(tilesOf(rolling)[0][3]), 12);
    // 25 full weeks plus Sun..Fri.
    assert.equal(tilesOf(compact).length, 25 * 7 + 6);
    assert.equal(svgSize(compact).width, 600);
    assert.ok(compact.includes('LAST 26 WEEKS'));
    // A calendar year never draws days after the render date.
    assert.equal(tilesOf(year2026).length, 352);
    assert.equal(tilesOf(year2025).length, 365);
    assert.ok(year2026.includes('AI TOKEN ACTIVITY · 2026'));

    // A past year has no "today" and shows its best streak instead of a live one.
    assert.ok(!year2025.includes('class="th-today"'));
    assert.ok(year2025.includes('>day best streak<'));
    assert.ok(year2025.includes('Daily average'));
    assert.ok(year2025.includes('all-time'), 'History outside the window is summarised');

    for (const svg of [rolling, compact, year2026]) {
      const { width } = svgSize(svg);
      for (const m of tilesOf(svg)) {
        const x = Number(m[1]);
        assert.ok(x >= 56 && x + Number(m[3]) <= width - 24, `Tile out of bounds at x=${x}`);
      }
    }

    for (const mon of ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']) {
      assert.ok(year2026.includes(`>${mon}<`), `Missing month header ${mon}`);
    }
  });

  it('applies log-scaled intensity across L0-L4 for multi-order-of-magnitude data', () => {
    const values = [50_000, 500_000, 5_000_000, 50_000_000, 500_000_000];
    const thresholds = computeLogThresholds(values);
    assert.equal(levelForValue(0, thresholds), 0);
    assert.equal(levelForValue(50_000, thresholds), 1);
    assert.equal(levelForValue(1_000_000, thresholds), 2);
    assert.equal(levelForValue(20_000_000, thresholds), 3);
    assert.equal(levelForValue(500_000_000, thresholds), 4);
  });

  it('handles 0 active days gracefully without NaN or broken markup', () => {
    const emptyLedger = mergeShards([], {
      updatedAt: '2026-12-18T12:00:00.000Z',
      asOfDate: '2026-12-18',
      weeks: 52,
    });

    const dark = renderHeatmapSvg(emptyLedger, { theme: 'dark', now: NOW });
    const light = renderHeatmapSvg(emptyLedger, { theme: 'light', weeks: 26, now: NOW });

    for (const svg of [dark, light]) {
      assertValidSvgXml(svg);
      assertCamoSafe(svg);
      assert.ok(svg.includes('>0</tspan>'));
      assert.ok(svg.includes('0 active days'));
      assert.ok(svg.includes('0 days</text>'));
      assert.ok(!svg.includes('class="th-flame"'));
    }
  });

  it('handles a single-provider ledger with a 100% legend and a hot tile', () => {
    const ledger = mergeShards([oneDayShard('2026-12-18', 'claude', 10_750_000)], {
      updatedAt: '2026-12-18T12:00:00.000Z',
      asOfDate: '2026-12-18',
    });

    const svg = renderHeatmapSvg(ledger, { theme: 'dark', now: NOW });
    assertValidSvgXml(svg);
    assertCamoSafe(svg);

    assert.ok(svg.includes('10.8M · 100%'));
    assert.ok(!svg.includes('>Codex<'), 'Tools with no usage are left out of the legend');
    assert.ok(svg.includes(`fill="${THEMES.dark.levels[4]}"><title>`), 'Only active day is the hottest');
    assert.ok(svg.includes(`fill="${THEMES.dark.providers.claude}" />`), 'Tool-mix bar uses the Claude colour');
    assert.ok(svg.includes('1 active day ·'));
  });

  it('draws a day logged just past midnight east of UTC instead of hiding it as the future', () => {
    const ledger = mergeShards([oneDayShard('2026-12-19', 'codex', 5_000_000)], {
      updatedAt: '2026-12-19T00:30:00.000Z',
    });
    const svg = renderHeatmapSvg(ledger, { theme: 'light', now: '2026-12-18T23:30:00Z' });
    assertValidSvgXml(svg);
    assert.ok(svg.includes('Sat, Dec 19, 2026: 5.00M tokens'));
  });

  it('can render without motion', () => {
    const svg = renderHeatmapSvg(sampleLedger, { theme: 'dark', now: NOW, animate: false });
    assertValidSvgXml(svg);
    assertCamoSafe(svg);
    assert.ok(!svg.includes('<style>'));
    assert.ok(!svg.includes('class="th-'));
    assert.ok(!svg.includes('animation-delay'));
  });

  it('escapes custom title, badge, and scopeNote against XML/XSS injection', () => {
    const hostileLedger = {
      ...sampleLedger,
      scopeNote: '<script>alert("xss")</script> & co',
    };
    const withNote = renderHeatmapSvg(hostileLedger, {
      theme: 'light',
      now: NOW,
      title: 'Tokens <script> & "Stats"',
    });
    const withBadge = renderHeatmapSvg(sampleLedger, {
      theme: 'dark',
      now: NOW,
      badge: '<img src=x onerror=alert(1)>',
    });

    for (const svg of [withNote, withBadge]) {
      assertValidSvgXml(svg);
      assertCamoSafe(svg);
    }
    assert.ok(withNote.includes('Tokens &lt;script&gt; &amp; &quot;Stats&quot;'));
    assert.ok(withNote.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; co'));
    assert.ok(withBadge.includes('&lt;img src=x onerror=alert(1)&gt;'));
  });

  it('rejects invalid theme values and formats token counts accurately', () => {
    assert.throws(
      () => renderHeatmapSvg(sampleLedger, { theme: 'neon' }),
      /Invalid theme/,
    );
    assert.throws(() => renderHeatmapSvg(null), /MergedLedger/);
    assert.equal(formatTokens(0), '0');
    assert.equal(formatTokens(850), '850');
    assert.equal(formatTokens(42_300), '42.3K');
    assert.equal(formatTokens(1_450_000), '1.45M');
    assert.equal(formatTokens(32_435_974), '32.4M');
    assert.equal(formatTokens(801_518_293), '802M');
    assert.equal(formatTokens(9_703_404_877), '9.70B');
  });

  it('handles minimal hand-written ledgers without providers breakdown or window', () => {
    const minimalLedger = {
      updatedAt: '2026-12-18',
      scopeNote: 'Local workstation telemetry',
      totals: { totalTokens: 50_000_000 },
      daily: [
        { date: '2026-12-17', total: 15_000_000, calls: 100 },
        { date: '2026-12-18', total: 35_000_000, calls: 220 },
        { date: 'not-a-date', total: 99 },
      ],
    };

    const svg = renderHeatmapSvg(minimalLedger, { theme: 'light', now: NOW });
    assertValidSvgXml(svg);
    assertCamoSafe(svg);
    assert.ok(svg.includes('>50.0M</tspan>'));
    assert.ok(svg.includes('35.0M'));
    assert.ok(svg.includes('Local workstation telemetry'));
    // Days with no per-tool split still get a neutral tool-mix bar.
    assert.ok(svg.includes(`fill="${THEMES.light.other}" />`));
  });

  it('exports TokenHeatElement safely in non-DOM Node environments', () => {
    assert.equal(typeof TokenHeatElement, 'function');
    assert.deepEqual(TokenHeatElement.observedAttributes, [
      'src',
      'theme',
      'weeks',
      'title',
    ]);
  });
});
