/**
 * Sleek GitHub-native static SVG renderer for tokenheat MergedLedger (`ai-usage.json`).
 *
 * Pure Node ESM with zero external dependencies.
 * Generates compact (~890x236px), GitHub Camo-safe static SVGs (zero <script>,
 * zero event handlers, zero external fonts or URLs) with a 53-week full-year
 * contribution matrix (10x10px rx="2" hairline tiles), right-hand Year Rail,
 * sleek inline header stat strip, and 4px proportional provider bar.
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
    border: '#d0d7de',
    frameBg: '#ffffff',
    frameBorder: '#d0d7de',
    text: '#1f2328',
    muted: '#656d76',
    mutedSoft: '#8c959f',
    yearActiveBg: '#0969da',
    yearActiveText: '#ffffff',
    yearInactiveText: '#656d76',
    cellStroke: 'rgba(27, 31, 35, 0.06)',
    levels: Object.freeze(['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39']),
    providers: Object.freeze({
      codex: '#2da44e',
      claude: '#d97706',
      antigravity: '#0969da',
    }),
  }),
  dark: Object.freeze({
    bg: '#0d1117',
    border: '#30363d',
    frameBg: '#0d1117',
    frameBorder: '#30363d',
    text: '#e6edf3',
    muted: '#8b949e',
    mutedSoft: '#6e7681',
    yearActiveBg: '#1f6feb',
    yearActiveText: '#ffffff',
    yearInactiveText: '#8b949e',
    cellStroke: 'rgba(255, 255, 255, 0.06)',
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
 * Formats a token count concisely (e.g. 9.73B, 793M, 32.4M, 1.45M, 42.3K, 850).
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
 * Builds a full calendar-year (Jan 1 – Dec 31, 53 columns x 7 rows) grid matching
 * GitHub's native profile contribution matrix.
 *
 * @param {number} year
 * @param {Map<string, object>} dailyMap
 */
function buildCalendarYearGrid(year, dailyMap) {
  const startIso = `${year}-01-01`;
  const endIso = `${year}-12-31`;
  const startDay = isoDateToDayNumber(startIso);
  const endDay = isoDateToDayNumber(endIso);
  const startDow = new Date(startDay * MS_PER_DAY).getUTCDay();
  const gridStartSunday = startDay - startDow;

  const weeks = [];
  const monthLabels = [];
  const seenMonths = new Set();

  let cursor = gridStartSunday;
  let col = 0;

  while (cursor <= endDay) {
    const days = [];
    for (let row = 0; row < 7; row += 1) {
      const dayNum = cursor + row;
      if (dayNum < startDay || dayNum > endDay) {
        days.push(null);
        continue;
      }
      const dt = new Date(dayNum * MS_PER_DAY);
      const iso = dt.toISOString().slice(0, 10);
      days.push({ iso, row, col, entry: dailyMap.get(iso) ?? null });

      if (dt.getUTCDate() === 1) {
        const month = dt.getUTCMonth();
        if (!seenMonths.has(month)) {
          seenMonths.add(month);
          const labelCol = month === 0 ? col : row >= 5 ? col + 1 : col;
          monthLabels.push({ col: labelCol, label: MONTHS[month] });
        }
      }
    }
    weeks.push(days);
    cursor += 7;
    col += 1;
  }

  return {
    start: startIso,
    end: endIso,
    weeks,
    monthLabels,
    isCalendarYear: true,
    year,
  };
}

/**
 * Builds a rolling N-week Sunday-aligned grid ending on `endIso` (used when
 * callers explicitly request a compact span such as `weeks: 26`).
 *
 * @param {string} endIso
 * @param {number} weekCount
 * @param {Map<string, object>} dailyMap
 */
function buildRollingGrid(endIso, weekCount, dailyMap) {
  const endDay = isoDateToDayNumber(endIso);
  const endDow = new Date(endDay * MS_PER_DAY).getUTCDay();
  const endSunday = endDay - endDow;
  const startDay = endSunday - (weekCount - 1) * 7;

  const weeks = [];
  const monthLabels = [];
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
        monthLabels.push({ col: 0, label: MONTHS[dt.getUTCMonth()] });
      } else if (dt.getUTCDate() === 1 && !seenMonths.has(monthKey)) {
        seenMonths.add(monthKey);
        const labelCol = row >= 5 ? col + 1 : col;
        monthLabels.push({ col: labelCol, label: MONTHS[dt.getUTCMonth()] });
      }
    }
    weeks.push(days);
    cursor += 7;
    col += 1;
  }

  return {
    start: dayNumberToIsoDate(startDay),
    end: endIso,
    weeks,
    monthLabels,
    isCalendarYear: false,
    year: Number(endIso.slice(0, 4)),
  };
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
  const rawProviders =
    ledger.providers && typeof ledger.providers === 'object'
      ? ledger.providers
      : {};

  const providers = PROVIDER_ORDER.map((key) => {
    const p =
      rawProviders[key] && typeof rawProviders[key] === 'object'
        ? rawProviders[key]
        : {};
    const meta = DEFAULT_PROVIDER_META[key];
    return {
      key,
      label:
        typeof p.label === 'string' && p.label.trim()
          ? p.label.trim()
          : meta.label,
      modelFamily:
        typeof p.modelFamily === 'string' && p.modelFamily.trim()
          ? p.modelFamily.trim()
          : meta.modelFamily,
      totalTokens: Math.max(0, Number(p.totalTokens) || 0),
    };
  });

  const providerSum = providers.reduce((acc, p) => acc + p.totalTokens, 0);
  const rawTotals =
    ledger.totals && typeof ledger.totals === 'object' ? ledger.totals : {};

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

  const rawPeak =
    rawTotals.peakDay && typeof rawTotals.peakDay === 'object'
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
  const rawScopeNote =
    typeof ledger.scopeNote === 'string' ? ledger.scopeNote.trim() : '';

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
    rawScopeNote,
  };
}

/**
 * Checks if a scopeNote is one of the generic default notes produced by mergeShards.
 * @param {string} note
 */
function isDefaultScopeNote(note) {
  if (!note) return true;
  return /^Local telemetry across Codex, Claude, and Antigravity(?:\s*\(\d+ machines\))?$/i.test(
    note,
  );
}

/**
 * Renders a sleek, compact (~890x236px), GitHub-native Camo-safe static SVG
 * contribution heatmap card with right-hand Year Rail from a MergedLedger.
 *
 * @param {import('../schema.mjs').MergedLedger} ledger
 * @param {{
 *   theme?: 'dark' | 'light',
 *   weeks?: number,
 *   year?: number,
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

  const dailyMap = new Map();
  const yearsSet = new Set();
  const validDates = [];

  for (const row of data.daily) {
    const iso = extractIsoDate(row?.date);
    if (!iso) continue;
    dailyMap.set(iso, row);
    validDates.push(iso);
    if (Number(row.total) > 0) {
      yearsSet.add(Number(iso.slice(0, 4)));
    }
  }
  validDates.sort();

  const windowEnd = extractIsoDate(ledger?.window?.end);
  const latestDaily =
    validDates.length > 0 ? validDates[validDates.length - 1] : null;
  const effectiveEnd = windowEnd ?? latestDaily ?? data.updatedDate;

  const sortedYears = Array.from(yearsSet).sort((a, b) => b - a);
  const activeYear =
    Number.isInteger(options.year) && options.year >= 2000 && options.year <= 2100
      ? options.year
      : sortedYears.length > 0
        ? sortedYears[0]
        : Number(effectiveEnd.slice(0, 4));

  const requestedWeeks =
    Number.isInteger(options.weeks) && options.weeks >= 1
      ? Math.min(options.weeks, 104)
      : undefined;

  // Default to full-year 53-col calendar matrix (Jan-Dec <activeYear>);
  // honor explicit compact spans (e.g. weeks: 26) cleanly as rolling windows.
  const useCalendarYear =
    Number.isInteger(options.year) ||
    requestedWeeks === undefined ||
    requestedWeeks >= 52;

  const cal = useCalendarYear
    ? buildCalendarYearGrid(activeYear, dailyMap)
    : buildRollingGrid(effectiveEnd, requestedWeeks, dailyMap);

  const gridCols = Math.max(1, cal.weeks.length);

  // Compute log-scaled intensity thresholds across visible days (falling back to all daily)
  const visibleValues = [];
  for (const wk of cal.weeks) {
    for (const day of wk) {
      if (day?.entry && Number(day.entry.total) > 0) {
        visibleValues.push(Number(day.entry.total));
      }
    }
  }
  const thresholds = computeLogThresholds(
    visibleValues.length > 0
      ? visibleValues
      : data.daily.map((d) => Number(d?.total) || 0),
  );

  // Sleek GitHub-native geometry:
  // Full year (53 cols): 890 x 236, 10x10px rx="2" tiles, 3px gap, right-hand 90px Year Rail
  // Compact (e.g. 26 cols): 720 x 244, 13x13px rx="2" tiles, 4px gap, right-hand 90px Year Rail
  const isCompact = gridCols <= 30;
  const padX = 20;
  const railW = 90;
  const railGap = 14;
  const dayRailW = 44; // 12px inner left pad + 32px Mon/Wed/Fri column
  const frameRightPad = 16;

  const cell = isCompact ? 13 : 10;
  const gap = isCompact ? 4 : 3;
  const step = cell + gap;
  const gridW = gridCols * cell + (gridCols - 1) * gap;
  const gridH = 7 * cell + 6 * gap;

  const minFrameW = isCompact ? 576 : 746;
  const frameW = Math.max(minFrameW, dayRailW + gridW + frameRightPad);
  const width = padX + frameW + railGap + railW + padX; // 890 for 53-col full year
  const contentW = width - padX * 2; // 850

  const headerY = 29;
  const frameX = padX;
  const frameY = 44;
  const gridX = frameX + dayRailW + (isCompact ? Math.floor((frameW - dayRailW - frameRightPad - gridW) / 2) : 0);
  const gridY = frameY + 28;
  const frameH = 28 + gridH + 24; // 140 for 53-col (10x10 tiles)

  const railX = frameX + frameW + railGap; // 780 for 53-col
  const barY = frameY + frameH + 12; // 196
  const barH = 4;
  const legendRowY = barY + barH + 19; // 219
  const height = legendRowY + 17; // 236

  // Right-hand Year Rail pills (GitHub signature active blue pill + subtle muted history)
  const railItems = [{ label: String(activeYear), active: true }];
  if (sortedYears.length > 1) {
    for (const yr of sortedYears) {
      if (yr !== activeYear && railItems.length < 3) {
        railItems.push({ label: String(yr), active: false });
      }
    }
    if (railItems.length < 4) {
      railItems.push({ label: 'All', active: false });
    }
  } else {
    railItems.push({ label: String(activeYear - 1), active: false });
  }

  const pillH = 29;
  const pillGap = 6;
  const yearRailSvg = railItems.map((item, idx) => {
    const py = frameY + idx * (pillH + pillGap);
    if (item.active) {
      return [
        `    <rect x="${railX}" y="${py}" width="${railW}" height="${pillH}" rx="6" fill="${t.yearActiveBg}" />`,
        `    <text x="${railX + 14}" y="${py + 19}" font-family="${SANS_FONT}" font-size="12" font-weight="600" fill="${t.yearActiveText}">${esc(item.label)}</text>`,
      ].join('\n');
    }
    return `    <text x="${railX + 14}" y="${py + 19}" font-family="${SANS_FONT}" font-size="12" font-weight="500" fill="${t.yearInactiveText}">${esc(item.label)}</text>`;
  });

  // Month header labels (collision-free and right-edge safe)
  const monthSvg = [];
  let lastMonthX = -Infinity;
  const minMonthGap = isCompact ? 34 : 28;
  for (const m of cal.monthLabels) {
    if (m.col < 0 || m.col >= gridCols) continue;
    const x = gridX + m.col * step;
    if (x - lastMonthX < minMonthGap) continue;
    if (x > gridX + gridW - 20) continue;
    lastMonthX = x;
    monthSvg.push(
      `<text x="${x}" y="${frameY + 19}" font-family="${SANS_FONT}" font-size="10.5" font-weight="500" fill="${t.muted}">${esc(m.label)}</text>`,
    );
  }

  // Day labels (Mon, Wed, Fri)
  const dayLabelRows = [
    { row: 1, label: 'Mon' },
    { row: 3, label: 'Wed' },
    { row: 5, label: 'Fri' },
  ];
  const dayLabelSvg = dayLabelRows.map(
    (d) =>
      `<text x="${frameX + 12}" y="${gridY + d.row * step + cell / 2}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="10" fill="${t.muted}">${d.label}</text>`,
  );

  // Daily contribution tiles (crisp 10x10px rx="2" hairline squares)
  const cellRects = [];
  for (const wk of cal.weeks) {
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
        `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="2" fill="${t.levels[level]}" stroke="${t.cellStroke}" stroke-width="1"><title>${esc(tooltip)}</title></rect>`,
      );
    }
  }

  // Matrix inner footer: left = `tokenheat · local telemetry`, right = `Less [][][][][] More` (10x10px rx="2")
  const swatchSize = 10;
  const swatchGap = 3;
  const swatchesTotalW = 5 * swatchSize + 4 * swatchGap; // 62
  const moreRightX = frameX + frameW - frameRightPad;
  const moreLabelW = 26;
  const swatchesStartX = moreRightX - moreLabelW - 5 - swatchesTotalW;
  const footerY = gridY + gridH + 16;

  const legendSwatches = t.levels.map(
    (fill, idx) =>
      `<rect x="${swatchesStartX + idx * (swatchSize + swatchGap)}" y="${footerY - 8.5}" width="${swatchSize}" height="${swatchSize}" rx="2" fill="${fill}" stroke="${t.cellStroke}" stroke-width="1" />`,
  );

  const defaultFooterLeft =
    data.machines > 1
      ? `tokenheat \u00b7 local telemetry (${data.machines} machines)`
      : 'tokenheat \u00b7 local telemetry';
  const matrixFooterLeft = isDefaultScopeNote(data.rawScopeNote)
    ? defaultFooterLeft
    : truncateText(data.rawScopeNote, isCompact ? 46 : 70);

  // Ultra-slim 4px proportional provider bar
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

  // Provider legend row directly beneath the 4px bar (7px dots, clean spacing)
  let legendX = padX;
  const providerLegend = providerList.map((p) => {
    const x = legendX;
    const pct = barDenom > 0 ? ((p.totalTokens / barDenom) * 100).toFixed(1) : '0.0';
    const statText = `${formatTokens(p.totalTokens)} (${pct}%)`;
    const estWidth = Math.round(
      12 + p.label.length * 6.8 + 6 + statText.length * 6.3 + 22,
    );
    legendX += estWidth;
    return [
      `    <circle cx="${x + 3.5}" cy="${legendRowY - 3.5}" r="3.5" fill="${p.color}" />`,
      `    <text x="${x + 12}" y="${legendRowY}" font-family="${SANS_FONT}" font-size="11.5"><tspan font-weight="600" fill="${t.text}">${esc(p.label)}</tspan><tspan dx="5" font-family="${MONO_FONT}" font-size="10.8" fill="${t.muted}">${esc(statText)}</tspan></text>`,
    ].join('\n');
  });

  // Single-line modern header: left = `9.73B tokens in 2026`, right = compact inline stat strip
  const rangeLabel = cal.isCalendarYear
    ? String(activeYear)
    : formatDateRange(cal.start, cal.end);
  const defaultHeading = cal.isCalendarYear
    ? `${formatTokens(data.totalTokens)} tokens in ${activeYear}`
    : `${formatTokens(data.totalTokens)} tokens \u00b7 ${rangeLabel}`;
  const headingText =
    typeof options.title === 'string' && options.title.trim()
      ? options.title.trim()
      : defaultHeading;

  const peakValText =
    data.peakDay.total > 0 ? formatTokens(data.peakDay.total) : '0';
  const statPairs = [
    { val: `${data.cacheHitRatePct.toFixed(1)}%`, lbl: 'cached' },
    { val: `${data.longestStreakDays}d`, lbl: 'streak' },
    { val: formatTokens(data.outputTokens), lbl: 'out' },
    { val: peakValText, lbl: 'peak' },
  ];
  const statSpans = statPairs
    .map((s, idx) => {
      const sep =
        idx > 0
          ? `<tspan fill="${t.mutedSoft}">  \u00b7  </tspan>`
          : '';
      return `${sep}<tspan font-family="${MONO_FONT}" font-weight="600" fill="${t.text}">${esc(s.val)}</tspan><tspan fill="${t.muted}"> ${esc(s.lbl)}</tspan>`;
    })
    .join('');
  const badgeExtra =
    typeof options.badge === 'string' && options.badge.trim()
      ? `<tspan fill="${t.mutedSoft}">  \u00b7  </tspan><tspan font-family="${MONO_FONT}" font-weight="500" fill="${t.muted}">${esc(options.badge.trim())}</tspan>`
      : '';

  const updatedLabel = `Updated ${formatMonthDay(data.updatedDate)}, ${data.updatedDate.slice(0, 4)}`;

  const clipId = `tokenheat-bar-clip-${themeName}`;
  const titleId = `tokenheat-title-${themeName}`;
  const descId = `tokenheat-desc-${themeName}`;
  const daysWord = data.activeDays === 1 ? 'day' : 'days';
  const providerSummaryDesc = providerList
    .map((p) => `${p.label} (${formatTokens(p.totalTokens)})`)
    .join(', ');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="${titleId} ${descId}">
  <title id="${titleId}">${esc(headingText)} (${data.activeDays} active ${daysWord})</title>
  <desc id="${descId}">Daily AI coding token activity (${esc(rangeLabel)}) across ${esc(providerSummaryDesc)}. ${data.cacheHitRatePct.toFixed(1)}% cached, ${data.longestStreakDays}d streak, ${esc(formatTokens(data.outputTokens))} output, ${esc(peakValText)} peak.</desc>
  <defs>
    <clipPath id="${clipId}">
      <rect x="${padX}" y="${barY}" width="${contentW}" height="${barH}" rx="2" />
    </clipPath>
  </defs>

  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" fill="${t.bg}" stroke="${t.border}" stroke-width="1" />

  <!-- Header -->
  <text x="${padX}" y="${headerY}" font-family="${SANS_FONT}" font-size="14.5" font-weight="600" letter-spacing="-0.015em" fill="${t.text}">${esc(headingText)}</text>
  <text x="${width - padX}" y="${headerY}" text-anchor="end" font-family="${SANS_FONT}" font-size="11.5">${statSpans}${badgeExtra}</text>

  <!-- Contribution matrix -->
  <rect x="${frameX}" y="${frameY}" width="${frameW}" height="${frameH}" rx="6" fill="${t.frameBg}" stroke="${t.frameBorder}" stroke-width="1" />
  <g>
    ${monthSvg.join('\n    ')}
    ${dayLabelSvg.join('\n    ')}
  </g>
  <g>
    ${cellRects.join('\n    ')}
  </g>
  <g>
    <text x="${frameX + 14}" y="${footerY}" font-family="${SANS_FONT}" font-size="11" fill="${t.muted}">${esc(matrixFooterLeft)}</text>
    <text x="${swatchesStartX - 5}" y="${footerY}" text-anchor="end" font-family="${SANS_FONT}" font-size="10.5" fill="${t.muted}">Less</text>
    ${legendSwatches.join('\n    ')}
    <text x="${moreRightX}" y="${footerY}" text-anchor="end" font-family="${SANS_FONT}" font-size="10.5" fill="${t.muted}">More</text>
  </g>

  <!-- Right-hand year rail -->
  <g>
${yearRailSvg.join('\n')}
  </g>

  <!-- Ultra-slim 4px provider bar and legend -->
  <g clip-path="url(#${clipId})">
    ${barRects.join('\n    ')}
  </g>
  <g>
${providerLegend.join('\n')}
    <text x="${width - padX}" y="${legendRowY}" text-anchor="end" font-family="${MONO_FONT}" font-size="10.5" fill="${t.mutedSoft}">${esc(updatedLabel)}</text>
  </g>
</svg>
`;
}

export default renderHeatmapSvg;
