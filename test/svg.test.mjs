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

  // Strip XML comments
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
      // Ensure no raw unescaped ampersands (only valid entities allowed)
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

    // Validate attribute syntax and entity escaping in attribute values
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

  // Inspect every real opening XML tag for inline event handler attributes (onload=, onclick=, etc.)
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

describe('renderHeatmapSvg', () => {
  const sampleLedger = mergeShards([makeSampleShard()], {
    updatedAt: '2026-12-18T12:00:00.000Z',
    asOfDate: '2026-12-18',
    weeks: 26,
  });

  it('renders valid, Camo-safe dark and light SVGs with exact theme palettes', () => {
    const dark = renderHeatmapSvg(sampleLedger, { theme: 'dark', weeks: 26 });
    const light = renderHeatmapSvg(sampleLedger, { theme: 'light', weeks: 26 });

    assertValidSvgXml(dark);
    assertCamoSafe(dark);
    assertValidSvgXml(light);
    assertCamoSafe(light);

    assert.notEqual(dark, light);
    assert.ok(dark.includes(`fill="${THEMES.dark.bg}"`));
    assert.ok(light.includes(`fill="${THEMES.light.bg}"`));
    assert.ok(dark.includes(`fill="${THEMES.dark.providers.codex}"`));
    assert.ok(light.includes(`fill="${THEMES.light.providers.codex}"`));

    // Verify all 4 footer metric chips are rendered
    for (const svg of [dark, light]) {
      assert.ok(svg.includes('Cache hit rate'));
      assert.ok(svg.includes('Longest streak'));
      assert.ok(svg.includes('Peak · Aug 22'));
      assert.ok(svg.includes('Output tokens'));
      assert.ok(svg.includes('Less'));
      assert.ok(svg.includes('More'));
      assert.ok(svg.includes('>Mon<'));
      assert.ok(svg.includes('>Wed<'));
      assert.ok(svg.includes('>Fri<'));
    }
  });

  it('supports both 26-week and 52-week grids with rounded rx="3" cells inside frame bounds', () => {
    const svg26 = renderHeatmapSvg(sampleLedger, { theme: 'dark', weeks: 26 });
    const svg52 = renderHeatmapSvg(sampleLedger, { theme: 'dark', weeks: 52 });

    assertValidSvgXml(svg26);
    assertCamoSafe(svg26);
    assertValidSvgXml(svg52);
    assertCamoSafe(svg52);

    const cellRe = /<rect x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)" rx="3" fill="[^"]+"/g;
    const cells26 = [...svg26.matchAll(cellRe)];
    const cells52 = [...svg52.matchAll(cellRe)];

    // 26-week grid ending Friday Dec 18 -> 25*7 + 6 = 181 cells
    assert.equal(cells26.length, 181);
    // 52-week grid ending Friday Dec 18 -> 51*7 + 6 = 363 cells
    assert.equal(cells52.length, 363);

    // Every cell stays inside the 840px canvas right edge (padX = 24 -> maxX <= 816)
    for (const m of [...cells26, ...cells52]) {
      const x = Number(m[1]);
      const w = Number(m[3]);
      assert.ok(x >= 70 && x + w <= 816, `Cell out of bounds: x=${x}, w=${w}`);
    }

    // 52-week card should be more compact vertically than 26-week card (smaller square cells)
    const h26 = Number(/height="(\d+)"/.exec(svg26)[1]);
    const h52 = Number(/height="(\d+)"/.exec(svg52)[1]);
    assert.ok(h52 < h26, `Expected 52-week height (${h52}) < 26-week height (${h26})`);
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
      weeks: 26,
    });

    const dark = renderHeatmapSvg(emptyLedger, { theme: 'dark', weeks: 26 });
    const light = renderHeatmapSvg(emptyLedger, { theme: 'light', weeks: 52 });

    assertValidSvgXml(dark);
    assertCamoSafe(dark);
    assertValidSvgXml(light);
    assertCamoSafe(light);

    assert.ok(dark.includes('0 tokens across 0 active days'));
    assert.ok(dark.includes('Peak day'));
    assert.ok(dark.includes('0.0%'));
  });

  it('handles a single-provider ledger cleanly with a full-width provider bar', () => {
    const singleShard = {
      schemaVersion: 1,
      parserVersion: '0.1.0',
      machineId: 'm_1234567890',
      sourceKind: 'local',
      timezone: 'UTC',
      updatedAt: '2026-12-18T12:00:00.000Z',
      days: {
        '2026-12-18': {
          claude: {
            inputUncached: 1_000_000,
            inputCached: 9_000_000,
            cacheWrite: 500_000,
            output: 250_000,
            thinking: 50_000,
            total: 10_750_000,
            calls: 42,
            sessions: 1,
            sessionHashes: ['abcdef01'],
          },
        },
      },
    };
    const ledger = mergeShards([singleShard], {
      updatedAt: '2026-12-18T12:00:00.000Z',
      asOfDate: '2026-12-18',
    });

    const svg = renderHeatmapSvg(ledger, { theme: 'dark' });
    assertValidSvgXml(svg);
    assertCamoSafe(svg);

    // Single active provider occupies full bar width (contentW = 792) in Claude color
    assert.ok(
      svg.includes(`width="792" height="8" fill="${THEMES.dark.providers.claude}"`),
      'Single active provider should occupy 100% of bar width',
    );
    assert.ok(svg.includes('100.0%'));
    assert.ok(svg.includes('1 active day'));
    // Single active day renders at highest intensity L4
    assert.ok(svg.includes(`rx="3" fill="${THEMES.dark.levels[4]}"`));
  });

  it('escapes custom title, badge, and scopeNote against XML/XSS injection', () => {
    const hostileLedger = {
      ...sampleLedger,
      scopeNote: '<script>alert("xss")</script> & telemetry',
    };
    const svg = renderHeatmapSvg(hostileLedger, {
      theme: 'light',
      title: 'Tokens <script> & "Stats"',
      badge: '<img src=x onerror=alert(1)>',
    });

    assertValidSvgXml(svg);
    assertCamoSafe(svg);
    assert.ok(svg.includes('Tokens &lt;script&gt; &amp; &quot;Stats&quot;'));
    assert.ok(svg.includes('&lt;img src=x onerror=alert(1)&gt;'));
  });

  it('rejects invalid theme values and formats token counts accurately', () => {
    assert.throws(
      () => renderHeatmapSvg(sampleLedger, { theme: 'neon' }),
      /Invalid theme/,
    );
    assert.equal(formatTokens(0), '0');
    assert.equal(formatTokens(850), '850');
    assert.equal(formatTokens(42_300), '42.3K');
    assert.equal(formatTokens(1_450_000), '1.45M');
    assert.equal(formatTokens(32_435_974), '32.4M');
    assert.equal(formatTokens(801_518_293), '802M');
    assert.equal(formatTokens(9_703_404_877), '9.70B');
  });

  it('handles minimal ledgers without window and legacy peakDay.tokens gracefully', () => {
    const minimalLedger = {
      updatedAt: '2026-12-18',
      scopeNote: 'Local workstation telemetry',
      totals: {
        totalTokens: 50_000_000,
        outputTokens: 1_200_000,
        thinkingTokens: 400_000,
        cacheHitRatePct: 92.5,
        apiCalls: 320,
        activeDays: 2,
        longestStreakDays: 2,
        currentStreakDays: 2,
        peakDay: { date: '2026-12-18', tokens: 35_000_000 },
      },
      providers: {
        codex: { totalTokens: 50_000_000 },
      },
      daily: [
        { date: '2026-12-17', total: 15_000_000, codex: 15_000_000, claude: 0, antigravity: 0, calls: 100, output: 400_000 },
        { date: '2026-12-18', total: 35_000_000, codex: 35_000_000, claude: 0, antigravity: 0, calls: 220, output: 800_000 },
      ],
    };

    const svg = renderHeatmapSvg(minimalLedger, { theme: 'light' });
    assertValidSvgXml(svg);
    assertCamoSafe(svg);
    assert.ok(svg.includes('Peak · Dec 18'));
    assert.ok(svg.includes('35.0M'));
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
