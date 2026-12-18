/**
 * Museum-grade static SVG renderer for tokenheat MergedLedger (`ai-usage.json`).
 *
 * Pure Node ESM with zero external dependencies.
 * Generates GitHub Camo-safe static SVGs (zero <script>, zero event handlers,
 * zero external fonts or URLs) in both dark and light themes across 26-week
 * and 52-week contribution grids.
 */

const SANS_FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif";
const MONO_FONT =
  "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace";

const MONTHS = [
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
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const PROVIDER_ORDER = ['codex', 'claude', 'antigravity'];
const DEFAULT_PROVIDER_META = {
  codex: { label: 'Codex', modelFamily: 'GPT' },
  claude: { label: 'Claude', modelFamily: 'Claude' },
  antigravity: { label: 'Antigravity', modelFamily: 'Gemini' },
};

const MS_PER_DAY = 86_400_000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const THEMES = Object.freeze({
  light: Object.freeze({
    bg: '#ffffff',
    border: '#e2e8f0',
    surface: '#f8fafc',
    surfaceBorder: '#e2e8f0',
    text: '#0f172a',
    muted: '#475569',
    mutedSoft: '#64748b',
    badgeBg: '#f8fafc',
    badgeBorder: '#e2e8f0',
    badgeText: '#334155',
    cellStroke: 'rgba(15, 23, 42, 0.06)',
    levels: Object.freeze(['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39']),
    providers: Object.freeze({
      codex: '#2da44e',
      claude: '#d97706',
      antigravity: '#0062b8',
    }),
  }),
  dark: Object.freeze({
    bg: '#0d1117',
    border: '#30363d',
    surface: '#161b22',
    surfaceBorder: '#30363d',
    text: '#f0f6fc',
    muted: '#8b949e',
    mutedSoft: '#7d8590',
    badgeBg: '#161b22',
    badgeBorder: '#30363d',
    badgeText: '#c9d1d9',
    cellStroke: 'rgba(240, 246, 252, 0.06)',
    levels: Object.freeze(['#161b22', '#0e4429', '#006d32', '#26a641', '#39d353']),
    providers: Object.freeze({
      codex: '#3fb950',
      claude: '#f0883e',
      antigravity: '#58a6ff',
    }),
  }),
});

/**
 * Escapes XML special characters for safe SVG text nodes and double-quoted attributes.
 * @param {unknown} value
 * @returns {string}
 */
function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * Formats a token count concisely (e.g. 9.70B, 802M, 32.4M, 1.45M, 42.3K, 850).
 * @param {number} value
 * @returns {string}
 */
export function formatTokens(value) {
  const n = Number.isFinite(value) && value > 0 ? value : 0;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e8) return `${Math.round(n / 1e6)}M`;
  if (n >= 1e7) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

/**
 * Formats an integer count concisely (e.g. 69.6K, 1.2M, 420).
 * @param {number} value
 * @returns {string}
 */
function formatShortCount(value) {
  const n = Number.isFinite(value) && value > 0 ? value : 0;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

function isoDateToDayNumber(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / MS_PER_DAY);
}

function dayNumberToIsoDate(dayNum) {
  return new Date(dayNum * MS_PER_DAY).toISOString().slice(0, 10);
}

function isIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function extractIsoDate(value) {
  if (typeof value !== 'string') return null;
  const slice = value.slice(0, 10);
  return isIsoDate(slice) ? slice : null;
}

function formatDateFull(iso) {
  const dt = new Date(`${iso}T00:00:00Z`);
  return `${DAYS[dt.getUTCDay()]}, ${MONTHS[dt.getUTCMonth()]} ${dt.getUTCDate()}, ${dt.getUTCFullYear()}`;
}

function formatMonthDay(iso) {
  const dt = new Date(`${iso}T00:00:00Z`);
  return `${MONTHS[dt.getUTCMonth()]} ${dt.getUTCDate()}`;
}

function formatDateRange(startIso, endIso) {
  const s = new Date(`${startIso}T00:00:00Z`);
  const e = new Date(`${endIso}T00:00:00Z`);
  const sy = s.getUTCFullYear();
  const ey = e.getUTCFullYear();
  const sm = MONTHS[s.getUTCMonth()];
  const em = MONTHS[e.getUTCMonth()];
  if (sy === ey) {
    return sm === em ? `${em} ${ey}` : `${sm}\u2013${em} ${ey}`;
  }
  return `${sm} ${sy}\u2013${em} ${ey}`;
}

function truncateText(text, maxChars) {
  const str = String(text ?? '').trim();
  if (str.length <= maxChars) return str;
  return `${str.slice(0, Math.max(1, maxChars - 1)).trimEnd()}\u2026`;
}

/**
 * Computes log10-scaled intensity thresholds `[t1, t2, t3]` separating
 * positive daily values into GitHub-style intensity levels L1..L4.
 *
 * Uses P05..P95 log10 anchors when >= 8 active days exist so a single tiny
 * outlier day cannot flatten the dynamic range of normal coding days.
 *
 * @param {number[]} values
 * @returns {[number, number, number]}
 */
export function computeLogThresholds(values) {
  const sorted = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);

  if (sorted.length === 0) return [0, 0, 0];

  const minVal = sorted[0];
  const maxVal = sorted[sorted.length - 1];
  if (minVal === maxVal) {
    return [maxVal * 0.25, maxVal * 0.5, maxVal * 0.75];
  }

  let lo =
    sorted.length >= 8
      ? Math.log10(sorted[Math.floor((sorted.length - 1) * 0.05)])
      : Math.log10(minVal);
  let hi =
    sorted.length >= 8
      ? Math.log10(sorted[Math.floor((sorted.length - 1) * 0.95)])
      : Math.log10(maxVal);

  if (hi <= lo) {
    lo = Math.log10(minVal);
    hi = Math.log10(maxVal);
  }

  const span = hi - lo;
  return [
    10 ** (lo + span * 0.25),
    10 ** (lo + span * 0.5),
    10 ** (lo + span * 0.75),
  ];
}

/**
 * Maps a daily token count to an intensity level `0 | 1 | 2 | 3 | 4`.
 * @param {number} value
 * @param {[number, number, number]} thresholds
 * @returns {0 | 1 | 2 | 3 | 4}
 */
export function levelForValue(value, thresholds) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value <= thresholds[0]) return 1;
  if (value <= thresholds[1]) return 2;
  if (value <= thresholds[2]) return 3;
  return 4;
}

/**
 * Resolves the Sunday-aligned calendar window for rendering.
 * @param {object} ledger
 * @param {number | undefined} requestedWeeks
 * @returns {{ start: string, end: string, weeks: number }}
 */
function resolveWindow(ledger, requestedWeeks) {
  const daily = Array.isArray(ledger?.daily) ? ledger.daily : [];
  const validDailyDates = daily
    .map((d) => extractIsoDate(d?.date))
    .filter(Boolean)
    .sort();

  const updatedDate = extractIsoDate(ledger?.updatedAt);
  const windowEnd = extractIsoDate(ledger?.window?.end);
  const latestDaily =
    validDailyDates.length > 0 ? validDailyDates[validDailyDates.length - 1] : null;

  const end =
    windowEnd ??
    latestDaily ??
    updatedDate ??
    new Date().toISOString().slice(0, 10);

  let weeks;
  if (Number.isInteger(requestedWeeks) && requestedWeeks >= 1) {
    weeks = Math.min(requestedWeeks, 104);
  } else if (
    Number.isInteger(ledger?.window?.weeks) &&
    ledger.window.weeks >= 1
  ) {
    weeks = Math.min(ledger.window.weeks, 104);
  } else {
    weeks = 26;
  }

  const endDayNum = isoDateToDayNumber(end);
  const endDow = new Date(endDayNum * MS_PER_DAY).getUTCDay();
  const endSundayNum = endDayNum - endDow;
  const startSundayNum = endSundayNum - (weeks - 1) * 7;

  return {
    start: dayNumberToIsoDate(startSundayNum),
    end,
    weeks,
  };
}

/**
 * Builds the 7-row Sunday-to-Saturday grid columns and month header anchors.
 * @param {string} windowStart
 * @param {string} windowEnd
 * @param {Map<string, object>} dailyMap
 */
function buildCalendar(windowStart, windowEnd, dailyMap) {
  const startDay = isoDateToDayNumber(windowStart);
  const endDay = isoDateToDayNumber(windowEnd);

  const weeks = [];
  const rawMonthLabels = [];
  const seenMonths = new Set();

  let cursor = startDay;
  let col = 0;

  while (cursor <= endDay) {
    const days = [];
    for (let row = 0; row < 7; row += 1) {
      const dayNum = cursor + row;
      if (dayNum > endDay) {
        days.push(null);
        continue;
      }
      const dt = new Date(dayNum * MS_PER_DAY);
      const iso = dt.toISOString().slice(0, 10);
      days.push({ iso, row, col, entry: dailyMap.get(iso) ?? null });

      const monthKey = `${dt.getUTCFullYear()}-${dt.getUTCMonth()}`;
      if (col === 0 && row === 0 && dt.getUTCDate() <= 14) {
        seenMonths.add(monthKey);
        rawMonthLabels.push({ col: 0, label: MONTHS[dt.getUTCMonth()] });
      } else if (dt.getUTCDate() === 1 && !seenMonths.has(monthKey)) {
        seenMonths.add(monthKey);
        const labelCol = row >= 5 ? col + 1 : col;
        rawMonthLabels.push({ col: labelCol, label: MONTHS[dt.getUTCMonth()] });
      }
    }
    weeks.push(days);
    cursor += 7;
    col += 1;
  }

  return { weeks, monthLabels: rawMonthLabels };
}

/**
 * Normalizes a MergedLedger (or compatible partial ledger) into safe primitives.
 * @param {object} ledger
 */
function normalizeLedger(ledger) {
  if (!ledger || typeof ledger !== 'object') {
    throw new TypeError('renderHeatmapSvg requires a MergedLedger object');
  }

  const daily = Array.isArray(ledger.daily) ? ledger.daily : [];
  const rawProviders = ledger.providers && typeof ledger.providers === 'object'
    ? ledger.providers
    : {};

  const providers = PROVIDER_ORDER.map((key) => {
    const p = rawProviders[key] && typeof rawProviders[key] === 'object'
      ? rawProviders[key]
      : {};
    const meta = DEFAULT_PROVIDER_META[key];
    return {
      key,
      label: typeof p.label === 'string' && p.label.trim() ? p.label.trim() : meta.label,
      modelFamily:
        typeof p.modelFamily === 'string' && p.modelFamily.trim()
          ? p.modelFamily.trim()
          : meta.modelFamily,
      totalTokens: Math.max(0, Number(p.totalTokens) || 0),
    };
  });

  const providerSum = providers.reduce((acc, p) => acc + p.totalTokens, 0);
  const rawTotals = ledger.totals && typeof ledger.totals === 'object' ? ledger.totals : {};

  const totalTokens = Math.max(
    0,
    Number.isFinite(Number(rawTotals.totalTokens))
      ? Number(rawTotals.totalTokens)
      : providerSum,
  );
  const outputTokens = Math.max(0, Number(rawTotals.outputTokens) || 0);
  const cacheHitRatePct = Math.max(
    0,
    Math.min(100, Number(rawTotals.cacheHitRatePct) || 0),
  );
  const apiCalls = Math.max(0, Number(rawTotals.apiCalls) || 0);
  const activeDays = Math.max(0, Number(rawTotals.activeDays) || 0);
  const longestStreakDays = Math.max(0, Number(rawTotals.longestStreakDays) || 0);
  const currentStreakDays = Math.max(0, Number(rawTotals.currentStreakDays) || 0);

  const rawPeak = rawTotals.peakDay && typeof rawTotals.peakDay === 'object'
    ? rawTotals.peakDay
    : null;
  const peakDate = extractIsoDate(rawPeak?.date);
  const peakTotal = Math.max(
    0,
    Number(rawPeak?.total ?? rawPeak?.tokens ?? 0) || 0,
  );

  const machines = Math.max(0, Number(ledger.machines) || 0);
  const updatedDate =
    extractIsoDate(ledger.updatedAt) ?? new Date().toISOString().slice(0, 10);
  const scopeNote =
    typeof ledger.scopeNote === 'string' && ledger.scopeNote.trim()
      ? ledger.scopeNote.trim()
      : 'Local telemetry across Codex, Claude, and Antigravity';

  return {
    daily,
    providers,
    totalTokens,
    outputTokens,
    cacheHitRatePct,
    apiCalls,
    activeDays,
    longestStreakDays,
    currentStreakDays,
    peakDay: { date: peakDate, total: peakTotal },
    machines,
    updatedDate,
    scopeNote,
  };
}

/**
 * Renders a crisp, GitHub Camo-safe static SVG heatmap card from a MergedLedger.
 *
 * @param {import('../schema.mjs').MergedLedger} ledger
 * @param {{
 *   theme?: 'dark' | 'light',
 *   weeks?: number,
 *   title?: string,
 *   badge?: string
 * }} [options={}]
 * @returns {string}
 */
export function renderHeatmapSvg(ledger, options = {}) {
  const themeName = options.theme ?? 'dark';
  if (themeName !== 'dark' && themeName !== 'light') {
    throw new RangeError(
      `Invalid theme ${JSON.stringify(themeName)}: expected "dark" or "light"`,
    );
  }
  const t = THEMES[themeName];
  const data = normalizeLedger(ledger);
  const windowInfo = resolveWindow(ledger, options.weeks);

  const width = 840;
  const padX = 24;
  const contentW = width - padX * 2; // 792

  const dailyMap = new Map();
  for (const row of data.daily) {
    const iso = extractIsoDate(row?.date);
    if (iso) dailyMap.set(iso, row);
  }

  const { weeks, monthLabels } = buildCalendar(
    windowInfo.start,
    windowInfo.end,
    dailyMap,
  );

  // Compute log-scaled thresholds from positive days visible in the rendered window
  // (falling back to all daily entries if window has none).
  const windowValues = [];
  for (const wk of weeks) {
    for (const day of wk) {
      if (day?.entry && Number(day.entry.total) > 0) {
        windowValues.push(Number(day.entry.total));
      }
    }
  }
  const thresholdValues =
    windowValues.length > 0
      ? windowValues
      : data.daily.map((d) => Number(d?.total) || 0);
  const thresholds = computeLogThresholds(thresholdValues);

  // Dynamic integer grid geometry tuned for both 26-week and 52-week layouts
  const gridCols = Math.max(1, weeks.length);
  const gap = gridCols <= 30 ? 6 : gridCols <= 40 ? 4 : gridCols <= 56 ? 3 : 2;
  const frameX = padX;
  const frameW = contentW; // 792
  const leftLabelCol = 50; // 16px frame left pad + 34px Mon/Wed/Fri rail
  const rightFramePad = 16;
  const availGridW = frameW - leftLabelCol - rightFramePad; // 726
  const cell = Math.max(
    6,
    Math.min(24, Math.floor((availGridW - (gridCols - 1) * gap) / gridCols)),
  );
  const step = cell + gap;
  const gridW = gridCols * cell + (gridCols - 1) * gap;
  const gridH = 7 * cell + 6 * gap;

  const frameY = 116;
  const gridX = frameX + leftLabelCol;
  const gridY = frameY + 34;
  const frameH = 34 + gridH + 34;

  const chipY = frameY + frameH + 14;
  const chipH = 54;
  const chipGap = 10;
  const chipW = (contentW - chipGap * 3) / 4; // 190.5
  const height = chipY + chipH + 22;

  // Stacked proportional provider bar
  const barY = 76;
  const barH = 8;
  const segGap = 2;
  const providerList = data.providers.map((p) => ({
    ...p,
    color: t.providers[p.key],
  }));
  const activeProviders = providerList.filter((p) => p.totalTokens > 0);
  const barDenom =
    activeProviders.reduce((acc, p) => acc + p.totalTokens, 0) || data.totalTokens;

  let barRects;
  if (activeProviders.length === 0 || barDenom <= 0) {
    barRects = [
      `<rect x="${padX}" y="${barY}" width="${contentW}" height="${barH}" fill="${t.levels[0]}" />`,
    ];
  } else {
    const usableBarW = contentW - segGap * (activeProviders.length - 1);
    const widths = activeProviders.map((p) =>
      Math.max(6, Math.round(usableBarW * (p.totalTokens / barDenom))),
    );
    const widthSum = widths.reduce((a, b) => a + b, 0);
    let maxIdx = 0;
    for (let i = 1; i < widths.length; i += 1) {
      if (widths[i] > widths[maxIdx]) maxIdx = i;
    }
    widths[maxIdx] += usableBarW - widthSum;

    let barCursor = padX;
    barRects = activeProviders.map((p, idx) => {
      const w = widths[idx];
      const rect = `<rect x="${barCursor}" y="${barY}" width="${w}" height="${barH}" fill="${p.color}" />`;
      barCursor += w + segGap;
      return rect;
    });
  }

  // Provider legend row (auto-spaced so items never collide with each other or Updated date)
  let legendX = padX;
  const providerLegend = providerList.map((p) => {
    const x = legendX;
    const pct = barDenom > 0 ? ((p.totalTokens / barDenom) * 100).toFixed(1) : '0.0';
    const statText = `${formatTokens(p.totalTokens)} \u00b7 ${pct}%`;
    const estWidth = Math.round(
      14 + p.label.length * 7.2 + 7 + statText.length * 6.7 + 26,
    );
    legendX += estWidth;
    return [
      `    <circle cx="${x + 4}" cy="99" r="4" fill="${p.color}" />`,
      `    <text x="${x + 14}" y="103" font-family="${SANS_FONT}" font-size="11.5"><tspan font-weight="600" fill="${t.text}">${esc(p.label)}</tspan><tspan dx="7" font-family="${MONO_FONT}" font-size="11" fill="${t.muted}">${esc(statText)}</tspan></text>`,
    ].join('\n');
  });

  // Month labels with collision & right-edge guard
  const monthSvg = [];
  let lastMonthX = -Infinity;
  for (const m of monthLabels) {
    if (m.col < 0 || m.col >= gridCols) continue;
    const x = gridX + m.col * step;
    if (x - lastMonthX < 30) continue;
    if (x > gridX + gridW - 22) continue;
    lastMonthX = x;
    monthSvg.push(
      `<text x="${x}" y="${frameY + 23}" font-family="${SANS_FONT}" font-size="11" font-weight="500" fill="${t.muted}">${esc(m.label)}</text>`,
    );
  }

  // Day labels (Mon, Wed, Fri)
  const dayLabelFontSize = cell <= 12 ? 9.5 : 10.5;
  const dayLabelRows = [
    { row: 1, label: 'Mon' },
    { row: 3, label: 'Wed' },
    { row: 5, label: 'Fri' },
  ];
  const dayLabelSvg = dayLabelRows.map(
    (d) =>
      `<text x="${frameX + 16}" y="${gridY + d.row * step + cell / 2}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${dayLabelFontSize}" fill="${t.muted}">${d.label}</text>`,
  );

  // Daily contribution cells (rx="3" GitHub rounded squares)
  const cellRects = [];
  for (const wk of weeks) {
    for (const day of wk) {
      if (!day) continue;
      const tokens = day.entry ? Math.max(0, Number(day.entry.total) || 0) : 0;
      const calls = day.entry ? Math.max(0, Number(day.entry.calls) || 0) : 0;
      const level = levelForValue(tokens, thresholds);
      const x = gridX + day.col * step;
      const y = gridY + day.row * step;
      const tooltip =
        tokens > 0
          ? `${formatDateFull(day.iso)}: ${formatTokens(tokens)} tokens (${calls.toLocaleString('en-US')} calls)`
          : `${formatDateFull(day.iso)}: No logged activity`;
      cellRects.push(
        `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="3" fill="${t.levels[level]}" stroke="${t.cellStroke}" stroke-width="1"><title>${esc(tooltip)}</title></rect>`,
      );
    }
  }

  // Less -> More legend (bottom-right of inner frame)
  const swatchSize = 11;
  const swatchGap = 4;
  const swatchesTotalW = 5 * swatchSize + 4 * swatchGap; // 71
  const moreRightX = frameX + frameW - 16; // 800
  const moreLabelW = 28;
  const swatchesStartX = moreRightX - moreLabelW - 6 - swatchesTotalW;
  const legendY = gridY + gridH + 19;
  const legendSwatches = t.levels.map(
    (fill, idx) =>
      `<rect x="${swatchesStartX + idx * (swatchSize + swatchGap)}" y="${legendY - 9}" width="${swatchSize}" height="${swatchSize}" rx="2.5" fill="${fill}" stroke="${t.cellStroke}" stroke-width="1" />`,
  );

  // 4 Footer metric chips
  const hasPeak = Boolean(data.peakDay.date && data.peakDay.total > 0);
  const chips = [
    { value: `${data.cacheHitRatePct.toFixed(1)}%`, label: 'Cache hit rate' },
    { value: `${data.longestStreakDays}d`, label: 'Longest streak' },
    hasPeak
      ? {
          value: formatTokens(data.peakDay.total),
          label: `Peak \u00b7 ${formatMonthDay(data.peakDay.date)}`,
        }
      : { value: '0', label: 'Peak day' },
    { value: formatTokens(data.outputTokens), label: 'Output tokens' },
  ];

  const chipSvg = chips.map((chip, idx) => {
    const x = padX + idx * (chipW + chipGap);
    return [
      `    <rect x="${x}" y="${chipY}" width="${chipW}" height="${chipH}" rx="8" fill="${t.surface}" stroke="${t.surfaceBorder}" stroke-width="1" />`,
      `    <text x="${x + 14}" y="${chipY + 24}" font-family="${MONO_FONT}" font-size="15" font-weight="700" fill="${t.text}">${esc(chip.value)}</text>`,
      `    <text x="${x + 14}" y="${chipY + 42}" font-family="${SANS_FONT}" font-size="11" fill="${t.muted}">${esc(chip.label)}</text>`,
    ].join('\n');
  });

  // Header title, subtitle, and badge
  const cardTitle =
    typeof options.title === 'string' && options.title.trim()
      ? options.title.trim()
      : 'AI Token Activity';
  const rangeLabel = formatDateRange(windowInfo.start, windowInfo.end);
  const daysWord = data.activeDays === 1 ? 'day' : 'days';
  const subtitle = `${formatTokens(data.totalTokens)} tokens across ${data.activeDays} active ${daysWord} \u00b7 ${rangeLabel}`;

  const defaultBadge =
    data.machines > 1
      ? `${data.machines} machines \u00b7 ${formatShortCount(data.apiCalls)} calls`
      : `${formatShortCount(data.apiCalls)} API calls`;
  const badgeText =
    typeof options.badge === 'string' && options.badge.trim()
      ? options.badge.trim()
      : defaultBadge;
  const badgeW = Math.max(
    112,
    Math.min(280, Math.round(badgeText.length * 6.8 + 26)),
  );
  const badgeX = width - padX - badgeW;

  const updatedLabel = `Updated ${formatMonthDay(data.updatedDate)}, ${data.updatedDate.slice(0, 4)}`;

  const streakSuffix =
    data.currentStreakDays > 0
      ? ` \u00b7 ${data.currentStreakDays}d current streak`
      : '';
  const frameFooterNote = `${truncateText(data.scopeNote, 76)}${streakSuffix}`;

  const clipId = `tokenheat-bar-clip-${themeName}`;
  const titleId = `tokenheat-title-${themeName}`;
  const descId = `tokenheat-desc-${themeName}`;
  const providerSummaryDesc = providerList
    .map((p) => `${p.label} (${formatTokens(p.totalTokens)})`)
    .join(', ');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="${titleId} ${descId}">
  <title id="${titleId}">${esc(cardTitle)} \u2014 ${esc(formatTokens(data.totalTokens))} tokens across ${data.activeDays} active ${daysWord}</title>
  <desc id="${descId}">Daily AI coding token activity (${esc(rangeLabel)}) across ${esc(providerSummaryDesc)}.</desc>
  <defs>
    <clipPath id="${clipId}">
      <rect x="${padX}" y="${barY}" width="${contentW}" height="${barH}" rx="4" />
    </clipPath>
  </defs>

  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${t.bg}" stroke="${t.border}" stroke-width="1" />

  <!-- Header -->
  <text x="${padX}" y="42" font-family="${SANS_FONT}" font-size="16" font-weight="700" letter-spacing="-0.02em" fill="${t.text}">${esc(cardTitle)}</text>
  <text x="${padX}" y="61" font-family="${SANS_FONT}" font-size="12.5" fill="${t.muted}">${esc(subtitle)}</text>

  <rect x="${badgeX}" y="26" width="${badgeW}" height="24" rx="6" fill="${t.badgeBg}" stroke="${t.badgeBorder}" stroke-width="1" />
  <text x="${badgeX + badgeW / 2}" y="42" text-anchor="middle" font-family="${MONO_FONT}" font-size="11" font-weight="600" fill="${t.badgeText}">${esc(badgeText)}</text>

  <!-- Provider breakdown bar and legend -->
  <g clip-path="url(#${clipId})">
    ${barRects.join('\n    ')}
  </g>
  <g>
${providerLegend.join('\n')}
    <text x="${width - padX}" y="103" text-anchor="end" font-family="${MONO_FONT}" font-size="10.5" fill="${t.mutedSoft}">${esc(updatedLabel)}</text>
  </g>

  <!-- Contribution grid -->
  <rect x="${frameX}" y="${frameY}" width="${frameW}" height="${frameH}" rx="8" fill="${t.bg}" stroke="${t.surfaceBorder}" stroke-width="1" />
  <g>
    ${monthSvg.join('\n    ')}
    ${dayLabelSvg.join('\n    ')}
  </g>
  <g>
    ${cellRects.join('\n    ')}
  </g>
  <g>
    <text x="${frameX + 16}" y="${legendY + 1}" font-family="${SANS_FONT}" font-size="10.5" fill="${t.mutedSoft}">${esc(frameFooterNote)}</text>
    <text x="${swatchesStartX - 6}" y="${legendY + 1}" text-anchor="end" font-family="${SANS_FONT}" font-size="10.5" fill="${t.muted}">Less</text>
    ${legendSwatches.join('\n    ')}
    <text x="${moreRightX}" y="${legendY + 1}" text-anchor="end" font-family="${SANS_FONT}" font-size="10.5" fill="${t.muted}">More</text>
  </g>

  <!-- Summary metric chips -->
  <g>
${chipSvg.join('\n')}
  </g>
</svg>
`;
}

export default renderHeatmapSvg;
