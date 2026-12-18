/**
 * tokenheat static SVG card.
 *
 * Renders a MergedLedger (`ai-usage.json`) as a self-contained SVG card that is
 * safe for GitHub's Camo image proxy: no <script>, no event handlers, no
 * external fonts or URLs. Motion is pure CSS, which GitHub keeps running inside
 * README images, and it switches off under `prefers-reduced-motion`.
 *
 * Top to bottom the card shows:
 *   - hero: total tokens for the window, and the live day streak
 *   - heatmap: one tile per day on an ember-to-gold scale (log-scaled levels)
 *   - tool mix: one stacked bar per week, split by Codex, Claude and Antigravity
 *   - legend: per-tool totals and shares, and the Less-to-More scale
 *   - stats: longest streak, peak day, best month and busiest weekday
 *
 * Every figure is computed from `ledger.daily` inside the visible window and
 * measured against the render date, so re-rendering once a day keeps the
 * streak honest even when no new data has been synced.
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
const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];
const PROVIDER_ORDER = ['codex', 'claude', 'antigravity'];
const DEFAULT_PROVIDER_LABELS = {
  codex: 'Codex',
  claude: 'Claude',
  antigravity: 'Antigravity',
};

const MS_PER_DAY = 86_400_000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Card palettes. `levels` is the L0..L4 heat scale for day tiles: neutral
 * empty, then ember to gold on dark and pale amber to burnt orange on light.
 */
export const THEMES = Object.freeze({
  light: Object.freeze({
    bg: '#ffffff',
    border: '#d0d7de',
    divider: '#eaeef2',
    text: '#1f2328',
    muted: '#656d76',
    mutedSoft: '#8c959f',
    cellStroke: 'rgba(27, 31, 35, 0.06)',
    levels: Object.freeze(['#ebedf0', '#ffe1a6', '#ffad5a', '#ee6a1f', '#b3330c']),
    heat: Object.freeze(['#b3330c', '#f0761f']),
    accent: '#e8590c',
    glow: '#ff8a3d',
    glowOpacity: 0.1,
    flame: Object.freeze(['#f59f00', '#d9480f', '#ffd43b']),
    idle: Object.freeze(['#afb8c1', '#d0d7de']),
    other: '#afb8c1',
    providers: Object.freeze({
      codex: '#2da44e',
      claude: '#d97706',
      antigravity: '#0969da',
    }),
  }),
  dark: Object.freeze({
    bg: '#0d1117',
    border: '#30363d',
    divider: '#21262d',
    text: '#e6edf3',
    muted: '#8b949e',
    mutedSoft: '#6e7681',
    cellStroke: 'rgba(255, 255, 255, 0.05)',
    levels: Object.freeze(['#161b22', '#5a1f0f', '#a8360f', '#f2701d', '#ffc847']),
    heat: Object.freeze(['#ff6a1a', '#ffd166']),
    accent: '#ff8a3d',
    glow: '#ff5a00',
    glowOpacity: 0.16,
    flame: Object.freeze(['#ffb347', '#ff4d1a', '#ffe08a']),
    idle: Object.freeze(['#484f58', '#30363d']),
    other: '#6e7681',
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

/** Rounds a coordinate to at most 2 decimals so the markup stays compact. */
function px(value) {
  return Number(value.toFixed(2));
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

/**
 * Formats a plain count concisely (e.g. 1.2M, 104K, 42.3K, 850).
 * @param {number} value
 * @returns {string}
 */
function formatCount(value) {
  const n = Number.isFinite(value) && value > 0 ? value : 0;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e5) return `${Math.round(n / 1e3)}K`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function isoDateToDayNumber(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / MS_PER_DAY);
}

function dayNumberToIsoDate(dayNum) {
  return new Date(dayNum * MS_PER_DAY).toISOString().slice(0, 10);
}

function weekdayOf(dayNum) {
  return new Date(dayNum * MS_PER_DAY).getUTCDay();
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
 * Resolves the render date ("today") as `YYYY-MM-DD`.
 * @param {Date | string | number | undefined} now
 * @returns {string}
 */
function resolveRenderDate(now) {
  if (now instanceof Date && Number.isFinite(now.getTime())) {
    return now.toISOString().slice(0, 10);
  }
  if (typeof now === 'number' && Number.isFinite(now)) {
    return new Date(now).toISOString().slice(0, 10);
  }
  const fromString = extractIsoDate(now);
  if (fromString) return fromString;
  return new Date().toISOString().slice(0, 10);
}

/**
 * Reads `ledger.daily` into a date-keyed map of clean, non-negative numbers.
 * @param {object} ledger
 * @returns {Map<string, { total: number, codex: number, claude: number, antigravity: number, calls: number }>}
 */
function readDaily(ledger) {
  const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const map = new Map();
  for (const row of Array.isArray(ledger.daily) ? ledger.daily : []) {
    const iso = extractIsoDate(row?.date);
    if (!iso) continue;
    const codex = num(row.codex);
    const claude = num(row.claude);
    const antigravity = num(row.antigravity);
    map.set(iso, {
      total: Math.max(num(row.total), codex + claude + antigravity),
      codex,
      claude,
      antigravity,
      calls: num(row.calls),
    });
  }
  return map;
}

/**
 * Longest run of consecutive days, and the current run ending today (or
 * yesterday, so a streak survives until a day is actually missed).
 * @param {number[]} dayNums ascending, unique
 * @param {number} todayDay
 */
function streakStats(dayNums, todayDay) {
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const day of dayNums) {
    run = prev !== null && day === prev + 1 ? run + 1 : 1;
    if (run > longest) longest = run;
    prev = day;
  }

  const days = new Set(dayNums);
  let current = 0;
  let cursor = days.has(todayDay)
    ? todayDay
    : days.has(todayDay - 1)
      ? todayDay - 1
      : null;
  while (cursor !== null && days.has(cursor)) {
    current += 1;
    cursor -= 1;
  }
  return { longest, current };
}

/**
 * Month header anchors for a Sunday-aligned grid.
 * @param {number} startDay
 * @param {number} endDay
 * @param {number} gridStart
 */
function monthAnchors(startDay, endDay, gridStart) {
  const labels = [];
  const first = new Date(startDay * MS_PER_DAY);
  if (first.getUTCDate() <= 14) {
    labels.push({ col: 0, label: MONTHS[first.getUTCMonth()] });
  }
  let year = first.getUTCFullYear();
  let month = first.getUTCMonth() + 1;
  for (;;) {
    if (month > 11) {
      month = 0;
      year += 1;
    }
    const dayNum = Math.floor(Date.UTC(year, month, 1) / MS_PER_DAY);
    if (dayNum > endDay) break;
    const col = Math.floor((dayNum - gridStart) / 7);
    // A month starting on Fri/Sat is labelled over its first full week.
    labels.push({ col: weekdayOf(dayNum) >= 5 ? col + 1 : col, label: MONTHS[month] });
    month += 1;
  }
  return labels;
}

function isDefaultScopeNote(note) {
  if (!note) return true;
  return /^Local telemetry across Codex, Claude, and Antigravity(?:\s*\(\d+ machines\))?$/i.test(
    note,
  );
}

const FLAME_OUTER =
  'M13 1.5C13.4 4.6 15.6 6.6 17.2 8.9C18.4 10.6 19.2 12.5 19.2 14.8C19.2 18.9 16 22.2 12 22.2C8 22.2 4.8 18.9 4.8 14.8C4.8 12.1 6 9.9 7.6 8.4C7.6 10.4 8.4 11.9 9.8 12.6C9.4 8.6 10.6 4.4 13 1.5Z';
const FLAME_INNER =
  'M12 22.2C10 22.2 8.6 20.6 8.6 18.6C8.6 16.4 10.3 15.1 11.3 13.4C11.7 14.9 12.5 15.9 13.6 16.4C13.6 15.2 14 14 14.7 13.1C15.7 14.4 16.2 16 16.2 17.9C16.2 20.4 14.4 22.2 12 22.2Z';

const MOTION_CSS = [
  '.th-hero{animation:th-up .7s cubic-bezier(.2,.8,.2,1) both}',
  '.th-c{animation:th-rise .5s cubic-bezier(.2,.8,.2,1) both}',
  '.th-b{transform-box:fill-box;transform-origin:50% 100%;animation:th-grow .6s cubic-bezier(.2,.8,.2,1) both}',
  '.th-today{animation:th-pulse 2.4s ease-in-out 1.8s infinite}',
  '.th-flame{transform-box:fill-box;transform-origin:50% 100%;animation:th-flicker 1.6s ease-in-out infinite}',
  '@keyframes th-up{from{opacity:0;transform:translateY(6px)}}',
  '@keyframes th-rise{from{opacity:0;transform:translateY(5px)}}',
  '@keyframes th-grow{from{transform:scaleY(0)}}',
  '@keyframes th-pulse{50%{opacity:.2}}',
  '@keyframes th-flicker{0%,100%{transform:scale(1,1) skewX(0deg)}25%{transform:scale(1.04,.96) skewX(-3deg)}50%{transform:scale(.97,1.05) skewX(2deg)}75%{transform:scale(1.02,.98) skewX(-1deg)}}',
  '@media (prefers-reduced-motion:reduce){.th-hero,.th-c,.th-b,.th-today,.th-flame{animation:none}}',
].join('\n    ');

/**
 * Renders the tokenheat card as a GitHub Camo-safe static SVG.
 *
 * By default the grid is the last 12 months ending on the render date (53
 * week columns, like GitHub's own graph). `weeks: 26` gives a compact
 * rolling window, and `year` shows one calendar year.
 *
 * @param {import('../schema.mjs').MergedLedger} ledger
 * @param {{
 *   theme?: 'dark' | 'light',
 *   weeks?: number,
 *   year?: number,
 *   title?: string,
 *   badge?: string,
 *   now?: Date | string | number,
 *   animate?: boolean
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
  if (!ledger || typeof ledger !== 'object') {
    throw new TypeError('renderHeatmapSvg requires a MergedLedger object');
  }
  const t = THEMES[themeName];
  const animate = options.animate !== false;

  // ---- Data -----------------------------------------------------------------
  const daily = readDaily(ledger);
  const activeIsos = [...daily.keys()]
    .filter((iso) => daily.get(iso).total > 0)
    .sort();
  const latestActive = activeIsos.length > 0 ? activeIsos[activeIsos.length - 1] : null;

  // A machine east of UTC can already have logged "tomorrow" relative to a
  // UTC clock in CI, so allow one day of skew before calling it the future.
  let todayIso = resolveRenderDate(options.now);
  if (
    latestActive &&
    isoDateToDayNumber(latestActive) - isoDateToDayNumber(todayIso) === 1
  ) {
    todayIso = latestActive;
  }
  const todayDay = isoDateToDayNumber(todayIso);

  const year =
    Number.isInteger(options.year) && options.year >= 2000 && options.year <= 2100
      ? options.year
      : null;
  const weeks =
    Number.isInteger(options.weeks) && options.weeks >= 1
      ? Math.min(options.weeks, 104)
      : 52;

  let startDay;
  let endDay;
  let scopeLabel;
  if (year !== null) {
    startDay = isoDateToDayNumber(`${year}-01-01`);
    endDay = isoDateToDayNumber(`${year}-12-31`);
    scopeLabel = String(year);
  } else {
    // 52 weeks means a full year plus the current week: 53 columns, like GitHub.
    const columnCount = weeks === 52 ? 53 : weeks;
    endDay = todayDay;
    startDay = todayDay - weekdayOf(todayDay) - (columnCount - 1) * 7;
    scopeLabel = weeks === 52 ? 'Last 12 months' : `Last ${weeks} weeks`;
  }
  const isLive = todayDay >= startDay && todayDay <= endDay;
  const lastShownDay = Math.min(endDay, todayDay);
  const gridStart = startDay - weekdayOf(startDay);
  const columns = Math.floor((endDay - gridStart) / 7) + 1;

  /** @type {{ iso: string, dayNum: number, col: number, row: number, entry: ReturnType<typeof daily.get> | null }[]} */
  const tiles = [];
  for (let dayNum = startDay; dayNum <= lastShownDay; dayNum += 1) {
    const iso = dayNumberToIsoDate(dayNum);
    tiles.push({
      iso,
      dayNum,
      col: Math.floor((dayNum - gridStart) / 7),
      row: weekdayOf(dayNum),
      entry: daily.get(iso) ?? null,
    });
  }

  let windowTotal = 0;
  let windowCalls = 0;
  const providerTotals = { codex: 0, claude: 0, antigravity: 0 };
  const windowValues = [];
  const windowActiveDays = [];
  let peak = null;
  const monthTotals = new Map();
  const weekdayTotals = [0, 0, 0, 0, 0, 0, 0];
  const weekTotals = Array.from({ length: columns }, () => ({
    total: 0,
    codex: 0,
    claude: 0,
    antigravity: 0,
  }));

  for (const tile of tiles) {
    const e = tile.entry;
    if (!e || e.total <= 0) continue;
    windowTotal += e.total;
    windowCalls += e.calls;
    windowValues.push(e.total);
    windowActiveDays.push(tile.dayNum);
    if (!peak || e.total > peak.total) peak = { iso: tile.iso, total: e.total };
    const monthKey = tile.iso.slice(0, 7);
    monthTotals.set(monthKey, (monthTotals.get(monthKey) ?? 0) + e.total);
    weekdayTotals[tile.row] += e.total;
    const week = weekTotals[tile.col];
    week.total += e.total;
    for (const key of PROVIDER_ORDER) {
      providerTotals[key] += e[key];
      week[key] += e[key];
    }
  }

  let allTimeTotal = 0;
  for (const e of daily.values()) allTimeTotal += e.total;

  const thresholds = computeLogThresholds(windowValues);
  const activeDays = windowActiveDays.length;
  const windowStreaks = streakStats(windowActiveDays, todayDay);
  const liveStreaks = streakStats(
    activeIsos.map(isoDateToDayNumber).filter((d) => d <= todayDay),
    todayDay,
  );

  let bestMonth = null;
  for (const [key, total] of monthTotals) {
    if (!bestMonth || total > bestMonth.total) bestMonth = { key, total };
  }
  let busiestWeekday = null;
  for (let i = 0; i < 7; i += 1) {
    if (weekdayTotals[i] > 0 && (busiestWeekday === null || weekdayTotals[i] > weekdayTotals[busiestWeekday])) {
      busiestWeekday = i;
    }
  }
  const windowSpansYears =
    dayNumberToIsoDate(startDay).slice(0, 4) !== dayNumberToIsoDate(lastShownDay).slice(0, 4);

  const rawProviders =
    ledger.providers && typeof ledger.providers === 'object' ? ledger.providers : {};
  const providers = PROVIDER_ORDER.map((key) => {
    const custom = rawProviders[key]?.label;
    return {
      key,
      label:
        typeof custom === 'string' && custom.trim()
          ? custom.trim()
          : DEFAULT_PROVIDER_LABELS[key],
      total: providerTotals[key],
      color: t.providers[key],
    };
  });

  // ---- Geometry -------------------------------------------------------------
  const padX = 24;
  const labelW = 32;
  const cell = columns >= 40 ? 12 : columns >= 20 ? 16 : 20;
  const gap = columns >= 40 ? 3 : 4;
  const step = cell + gap;
  const radius = cell >= 16 ? 3 : 2.5;
  const gridW = columns * step - gap;
  const naturalW = padX * 2 + labelW + gridW;
  const width = Math.max(600, naturalW);
  const offsetX = Math.floor((width - naturalW) / 2);
  const labelX = padX + offsetX;
  const gridX = labelX + labelW;
  const contentW = width - padX * 2;
  const rightX = width - padX;

  const eyebrowY = 34;
  const totalY = 76;
  const subY = 98;
  const monthY = 126;
  const gridY = 135;
  const gridH = 7 * step - gap;
  const ribbonTop = gridY + gridH + 10;
  const ribbonH = 22;
  const ribbonBottom = ribbonTop + ribbonH;
  const legendY = ribbonBottom + 24;
  const dividerY = legendY + 16;
  const statValueY = dividerY + 28;
  const statLabelY = statValueY + 17;
  const height = statLabelY + 20;

  const ids = {
    card: `th-card-${themeName}`,
    heat: `th-heat-${themeName}`,
    line: `th-line-${themeName}`,
    glow: `th-glow-${themeName}`,
    flame: `th-flame-${themeName}`,
    title: `th-title-${themeName}`,
    desc: `th-desc-${themeName}`,
  };
  const delay = (ms) => (animate ? ` style="animation-delay:${ms}ms"` : '');

  // ---- Hero -----------------------------------------------------------------
  const customTitle =
    typeof options.title === 'string' && options.title.trim() ? options.title.trim() : '';
  const updatedIso = extractIsoDate(ledger.updatedAt);
  const syncedLabel = updatedIso
    ? `Synced ${formatMonthDay(updatedIso)}, ${updatedIso.slice(0, 4)}`
    : '';
  const eyebrowMax = Math.floor((contentW - (syncedLabel ? 150 : 0)) / 7.2);
  const eyebrow = truncateText(
    customTitle
      ? `${customTitle} \u00b7 ${scopeLabel}`
      : `AI TOKEN ACTIVITY \u00b7 ${scopeLabel.toUpperCase()}`,
    eyebrowMax,
  );

  const subParts = [
    plural(activeDays, 'active day'),
    `${formatCount(windowCalls)} model calls`,
  ];
  if (allTimeTotal > windowTotal * 1.005) {
    subParts.push(`${formatTokens(allTimeTotal)} all-time`);
  }
  const scopeNote = typeof ledger.scopeNote === 'string' ? ledger.scopeNote.trim() : '';
  if (!isDefaultScopeNote(scopeNote)) subParts.push(scopeNote);
  if (typeof options.badge === 'string' && options.badge.trim()) {
    subParts.push(options.badge.trim());
  }
  const subText = truncateText(subParts.join(' \u00b7 '), Math.floor((contentW - 190) / 6.5));

  // Right side of the hero: the live streak, or a past year's longest streak.
  const streakValue = isLive ? liveStreaks.current : windowStreaks.longest;
  const streakHot = streakValue > 0;
  let streakLabel = isLive ? 'day streak' : 'day best streak';
  if (isLive && !streakHot && latestActive) {
    streakLabel = `day streak \u00b7 last active ${formatMonthDay(latestActive)}`;
  }
  const flameX = rightX - 26;
  const flameY = totalY - 29;
  const flameAnimated = animate && isLive && streakHot;
  const flameSvg = [
    `<g transform="translate(${flameX} ${flameY}) scale(1.3)">`,
    `      <g${flameAnimated ? ' class="th-flame"' : ''}>`,
    `        <path d="${FLAME_OUTER}" fill="${streakHot ? `url(#${ids.flame})` : t.idle[0]}" />`,
    `        <path d="${FLAME_INNER}" fill="${streakHot ? t.flame[2] : t.idle[1]}" />`,
    '      </g>',
    '    </g>',
  ].join('\n');

  // ---- Heatmap --------------------------------------------------------------
  const monthSvg = [];
  let lastMonthX = -Infinity;
  for (const m of monthAnchors(startDay, endDay, gridStart)) {
    if (m.col < 0 || m.col >= columns) continue;
    const x = gridX + m.col * step;
    if (x - lastMonthX < 28 || x > gridX + gridW - 18) continue;
    lastMonthX = x;
    monthSvg.push(
      `<text x="${x}" y="${monthY}" font-size="10.5" fill="${t.muted}">${m.label}</text>`,
    );
  }

  const dayLabelSvg = [
    [1, 'Mon'],
    [3, 'Wed'],
    [5, 'Fri'],
  ].map(
    ([row, label]) =>
      `<text x="${labelX}" y="${px(gridY + row * step + cell / 2 + 3.5)}" font-size="10" fill="${t.muted}">${label}</text>`,
  );

  const tileTitle = (tile) => {
    const e = tile.entry;
    return e && e.total > 0
      ? `${formatDateFull(tile.iso)}: ${formatTokens(e.total)} tokens, ${e.calls.toLocaleString('en-US')} calls`
      : `${formatDateFull(tile.iso)}: no activity`;
  };

  const emptyTiles = [];
  const hotColumns = new Map();
  for (const tile of tiles) {
    const value = tile.entry ? tile.entry.total : 0;
    const level = levelForValue(value, thresholds);
    const x = gridX + tile.col * step;
    const y = gridY + tile.row * step;
    if (level === 0) {
      emptyTiles.push(
        `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="${radius}"><title>${esc(tileTitle(tile))}</title></rect>`,
      );
      continue;
    }
    if (!hotColumns.has(tile.col)) hotColumns.set(tile.col, []);
    hotColumns
      .get(tile.col)
      .push(
        `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="${radius}" fill="${t.levels[level]}"><title>${esc(tileTitle(tile))}</title></rect>`,
      );
  }
  const hotSvg = [...hotColumns.entries()].map(
    ([col, rects]) =>
      `<g${animate ? ' class="th-c"' : ''}${delay(120 + col * 16)}>\n      ${rects.join('\n      ')}\n    </g>`,
  );

  let todaySvg = '';
  if (isLive) {
    const col = Math.floor((todayDay - gridStart) / 7);
    const x = gridX + col * step - 2;
    const y = gridY + weekdayOf(todayDay) * step - 2;
    todaySvg = `<rect${animate ? ' class="th-today"' : ''} x="${x}" y="${y}" width="${cell + 4}" height="${cell + 4}" rx="${radius + 1.5}" fill="none" stroke="${t.accent}" stroke-width="1.5" />`;
  }

  // ---- Tool mix: one stacked bar per week -----------------------------------
  // Heights use a square-root scale so quiet weeks stay visible next to peaks.
  let maxWeek = 0;
  for (const week of weekTotals) if (week.total > maxWeek) maxWeek = week.total;
  const ribbonSvg = [];
  weekTotals.forEach((week, col) => {
    if (week.total <= 0 || maxWeek <= 0) return;
    const barH = Math.max(2, Math.sqrt(week.total / maxWeek) * ribbonH);
    const x = gridX + col * step;
    const segments = [];
    let cursor = ribbonBottom;
    const parts = PROVIDER_ORDER.map((key) => [t.providers[key], week[key]]);
    const known = week.codex + week.claude + week.antigravity;
    if (week.total - known > week.total * 0.005) parts.push([t.other, week.total - known]);
    for (const [color, value] of parts) {
      const h = (barH * value) / week.total;
      if (h < 0.05) continue;
      cursor -= h;
      segments.push(
        `<rect x="${x}" y="${px(cursor)}" width="${cell}" height="${px(h)}" fill="${color}" />`,
      );
    }
    ribbonSvg.push(
      `<g${animate ? ' class="th-b"' : ''}${delay(220 + col * 16)}>${segments.join('')}</g>`,
    );
  });

  // ---- Legend ---------------------------------------------------------------
  const providerSum = providers.reduce((acc, p) => acc + p.total, 0);
  const shown = providers.filter((p) => p.total > 0);
  const legendProviders = shown.length > 0 ? shown : providers;
  let legendX = padX;
  const providerLegend = legendProviders.map((p) => {
    const share = providerSum > 0 ? (p.total / providerSum) * 100 : 0;
    const shareText = share > 0 && share < 1 ? '<1%' : `${Math.round(share)}%`;
    const stat = `${formatTokens(p.total)} \u00b7 ${shareText}`;
    const x = legendX;
    legendX += Math.round(12 + p.label.length * 7 + 6 + stat.length * 6.7 + 20);
    return [
      `<circle cx="${x + 4}" cy="${legendY - 4}" r="4" fill="${p.color}" />`,
      `<text x="${x + 13}" y="${legendY}" font-size="11.5"><tspan font-weight="600" fill="${t.text}">${esc(p.label)}</tspan><tspan dx="6" font-family="${MONO_FONT}" font-size="11" fill="${t.muted}">${esc(stat)}</tspan></text>`,
    ].join('\n    ');
  });

  const swatch = 10;
  const swatchGap = 3;
  const swatchesW = 5 * swatch + 4 * swatchGap;
  const swatchesX = rightX - 28 - swatchesW;
  const scaleSvg = [
    `<text x="${swatchesX - 6}" y="${legendY}" text-anchor="end" font-size="10.5" fill="${t.muted}">Less</text>`,
    ...t.levels.map(
      (fill, idx) =>
        `<rect x="${swatchesX + idx * (swatch + swatchGap)}" y="${legendY - 9}" width="${swatch}" height="${swatch}" rx="2" fill="${fill}" stroke="${t.cellStroke}" />`,
    ),
    `<text x="${rightX}" y="${legendY}" text-anchor="end" font-size="10.5" fill="${t.muted}">More</text>`,
  ];

  // ---- Stats row ------------------------------------------------------------
  const stats = [
    isLive
      ? { value: plural(windowStreaks.longest, 'day'), label: 'Longest streak' }
      : {
          value: activeDays > 0 ? formatTokens(windowTotal / activeDays) : '0',
          label: 'Daily average',
        },
    peak
      ? { value: formatTokens(peak.total), label: `Peak day \u00b7 ${formatMonthDay(peak.iso)}` }
      : { value: '\u2014', label: 'Peak day' },
    bestMonth
      ? {
          value: formatTokens(bestMonth.total),
          label: `Best month \u00b7 ${MONTHS[Number(bestMonth.key.slice(5, 7)) - 1]}${windowSpansYears ? ` ${bestMonth.key.slice(0, 4)}` : ''}`,
        }
      : { value: '\u2014', label: 'Best month' },
    busiestWeekday !== null
      ? { value: WEEKDAYS[busiestWeekday], label: 'Busiest weekday' }
      : { value: '\u2014', label: 'Busiest weekday' },
  ];
  const colW = contentW / stats.length;
  const statsSvg = stats.map((s, idx) => {
    const x = px(padX + idx * colW + (idx > 0 ? 16 : 0));
    const parts = [
      `<text x="${x}" y="${statValueY}" font-size="17" font-weight="700" fill="${t.text}">${esc(s.value)}</text>`,
      `<text x="${x}" y="${statLabelY}" font-size="11" fill="${t.muted}">${esc(s.label)}</text>`,
    ];
    if (idx > 0) {
      const sx = px(padX + idx * colW);
      parts.unshift(
        `<line x1="${sx}" y1="${dividerY + 12}" x2="${sx}" y2="${height - 14}" stroke="${t.divider}" />`,
      );
    }
    return parts.join('\n    ');
  });

  // ---- Accessible summary ---------------------------------------------------
  const rangeText = formatDateRange(
    dayNumberToIsoDate(startDay),
    dayNumberToIsoDate(Math.max(startDay, lastShownDay)),
  );
  const titleText = `${customTitle || 'AI token activity'}: ${formatTokens(windowTotal)} tokens (${scopeLabel.toLowerCase()})`;
  const descText = [
    `Daily AI coding token heatmap for ${rangeText}`,
    `${plural(activeDays, 'active day')}`,
    `by tool: ${providers.map((p) => `${p.label} ${formatTokens(p.total)}`).join(', ')}`,
    isLive ? `current streak ${plural(liveStreaks.current, 'day')}` : null,
    `longest streak ${plural(windowStreaks.longest, 'day')}`,
    peak ? `peak day ${formatTokens(peak.total)} on ${formatMonthDay(peak.iso)}` : null,
  ]
    .filter(Boolean)
    .join('; ');

  const css = animate ? `\n  <style>\n    ${MOTION_CSS}\n  </style>` : '';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="${ids.title} ${ids.desc}" font-family="${SANS_FONT}">
  <title id="${ids.title}">${esc(titleText)}</title>
  <desc id="${ids.desc}">${esc(descText)}.</desc>${css}
  <defs>
    <clipPath id="${ids.card}"><rect width="${width}" height="${height}" rx="12" /></clipPath>
    <linearGradient id="${ids.heat}" gradientUnits="userSpaceOnUse" x1="${padX}" y1="0" x2="${padX + 140}" y2="0"><stop offset="0" stop-color="${t.heat[0]}" /><stop offset="1" stop-color="${t.heat[1]}" /></linearGradient>
    <linearGradient id="${ids.line}" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${t.accent}" stop-opacity="0" /><stop offset="0.5" stop-color="${t.accent}" stop-opacity="0.85" /><stop offset="1" stop-color="${t.heat[1]}" stop-opacity="0" /></linearGradient>
    <radialGradient id="${ids.glow}" cx="0.92" cy="0" r="0.6"><stop offset="0" stop-color="${t.glow}" stop-opacity="${t.glowOpacity}" /><stop offset="1" stop-color="${t.glow}" stop-opacity="0" /></radialGradient>
    <linearGradient id="${ids.flame}" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="${t.flame[0]}" /><stop offset="1" stop-color="${t.flame[1]}" /></linearGradient>
  </defs>

  <g clip-path="url(#${ids.card})">
    <rect width="${width}" height="${height}" fill="${t.bg}" />
    <rect width="${width}" height="${height}" fill="url(#${ids.glow})" />
    <rect width="${width}" height="2" fill="url(#${ids.line})" />
  </g>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="11.5" fill="none" stroke="${t.border}" />

  <!-- Hero -->
  <g${animate ? ' class="th-hero"' : ''}>
    <text x="${padX}" y="${eyebrowY}" font-size="11" font-weight="600" letter-spacing="0.08em" fill="${t.muted}">${esc(eyebrow)}</text>
    ${syncedLabel ? `<text x="${rightX}" y="${eyebrowY}" text-anchor="end" font-family="${MONO_FONT}" font-size="10.5" fill="${t.mutedSoft}">${esc(syncedLabel)}</text>` : ''}
    <text x="${padX}" y="${totalY}"><tspan font-size="40" font-weight="700" letter-spacing="-0.02em" fill="url(#${ids.heat})">${esc(formatTokens(windowTotal))}</tspan><tspan dx="10" font-size="16" font-weight="500" fill="${t.muted}">tokens</tspan></text>
    <text x="${padX}" y="${subY}" font-size="12.5" fill="${t.muted}">${esc(subText)}</text>
    <text x="${rightX - 28}" y="${totalY}" text-anchor="end" font-size="36" font-weight="700" letter-spacing="-0.02em" fill="${streakHot ? t.text : t.mutedSoft}">${streakValue}</text>
    ${flameSvg}
    <text x="${rightX}" y="${subY}" text-anchor="end" font-size="12.5" fill="${t.muted}">${esc(streakLabel)}</text>
  </g>

  <!-- Heatmap -->
  <g>
    ${monthSvg.join('\n    ')}
    ${dayLabelSvg.join('\n    ')}
  </g>
  <g fill="${t.levels[0]}" stroke="${t.cellStroke}">
    ${emptyTiles.join('\n    ')}
  </g>
  <g stroke="${t.cellStroke}">
    ${hotSvg.join('\n    ')}
  </g>
  ${todaySvg}

  <!-- Tool mix per week -->
  <text x="${labelX}" y="${ribbonBottom - 4}" font-size="10" fill="${t.muted}">Tools</text>
  <g>
    ${ribbonSvg.join('\n    ')}
  </g>

  <!-- Legend -->
  <g>
    ${providerLegend.join('\n    ')}
    ${scaleSvg.join('\n    ')}
  </g>

  <!-- Stats -->
  <line x1="${padX}" y1="${dividerY}" x2="${rightX}" y2="${dividerY}" stroke="${t.divider}" />
  <g>
    ${statsSvg.join('\n    ')}
  </g>
</svg>
`;
}

export default renderHeatmapSvg;
