/**
 * <token-heat> — Zero-dependency Shadow DOM Web Component for tokenheat ledgers.
 *
 * Sleek GitHub-native 53-week full-year contribution graph with interactive
 * right-hand Year Rail (`2026`, `Last 12m`), provider filter pills
 * (`All · Codex · Claude · Antigravity`), floating hover tooltip, 4px
 * proportional provider bar, and inline lightweight stat strip.
 *
 * Usage:
 *   <script type="module" src="./token-heat.js"></script>
 *   <token-heat src="./ai-usage.json" theme="auto"></token-heat>
 *
 * Attributes:
 *   - src:   URL to a tokenheat MergedLedger JSON file (`ai-usage.json`)
 *   - theme: "auto" (default) | "light" | "dark"
 *   - weeks: optional grid span (defaults to full-year 53-week calendar view)
 *   - title: optional heading override
 *
 * Property:
 *   - el.data = ledgerObject (assign JSON directly without fetching)
 */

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
const PROVIDERS = ['codex', 'claude', 'antigravity'];
const DEFAULT_PROVIDER_META = {
  codex: { label: 'Codex', modelFamily: 'GPT' },
  claude: { label: 'Claude', modelFamily: 'Claude' },
  antigravity: { label: 'Antigravity', modelFamily: 'Gemini' },
};
const MS_PER_DAY = 86_400_000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function formatTokens(value) {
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

function extractIsoDate(value) {
  if (typeof value !== 'string') return null;
  const slice = value.slice(0, 10);
  if (!ISO_DATE_RE.test(slice)) return null;
  const [y, m, d] = slice.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
    ? slice
    : null;
}

function formatDateFull(iso) {
  const dt = new Date(`${iso}T00:00:00Z`);
  return `${DAYS[dt.getUTCDay()]}, ${MONTHS[dt.getUTCMonth()]} ${dt.getUTCDate()}, ${dt.getUTCFullYear()}`;
}

function formatMonthDay(iso) {
  const dt = new Date(`${iso}T00:00:00Z`);
  return `${MONTHS[dt.getUTCMonth()]} ${dt.getUTCDate()}`;
}

function computeLogThresholds(values) {
  const sorted = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return [0, 0, 0];
  const minVal = sorted[0];
  const maxVal = sorted[sorted.length - 1];
  if (minVal === maxVal) return [maxVal * 0.25, maxVal * 0.5, maxVal * 0.75];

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

function levelForValue(value, thresholds) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value <= thresholds[0]) return 1;
  if (value <= thresholds[1]) return 2;
  if (value <= thresholds[2]) return 3;
  return 4;
}

function computeLongestStreak(dates) {
  if (dates.length === 0) return 0;
  const nums = Array.from(new Set(dates))
    .sort()
    .map(isoDateToDayNumber);
  let best = 1;
  let run = 1;
  for (let i = 1; i < nums.length; i += 1) {
    if (nums[i] === nums[i - 1] + 1) {
      run += 1;
      if (run > best) best = run;
    } else {
      run = 1;
    }
  }
  return best;
}

function normalizeLedger(raw) {
  const daily = Array.isArray(raw?.daily) ? raw.daily : [];
  const rawProviders =
    raw?.providers && typeof raw.providers === 'object' ? raw.providers : {};

  const providers = {};
  for (const key of PROVIDERS) {
    const p =
      rawProviders[key] && typeof rawProviders[key] === 'object'
        ? rawProviders[key]
        : {};
    const meta = DEFAULT_PROVIDER_META[key];
    const pPeak =
      p.peakDay && typeof p.peakDay === 'object' ? p.peakDay : null;
    providers[key] = {
      label:
        typeof p.label === 'string' && p.label.trim()
          ? p.label.trim()
          : meta.label,
      modelFamily:
        typeof p.modelFamily === 'string' && p.modelFamily.trim()
          ? p.modelFamily.trim()
          : meta.modelFamily,
      totalTokens: Math.max(0, Number(p.totalTokens) || 0),
      outputTokens: Math.max(0, Number(p.outputTokens) || 0),
      cacheHitRatePct: Math.max(0, Math.min(100, Number(p.cacheHitRatePct) || 0)),
      activeDays: Math.max(0, Number(p.activeDays) || 0),
      longestStreakDays: Math.max(0, Number(p.longestStreakDays) || 0),
      peakDay: {
        date: extractIsoDate(pPeak?.date),
        total: Math.max(0, Number(pPeak?.total ?? pPeak?.tokens ?? 0) || 0),
      },
    };
  }

  const rawTotals =
    raw?.totals && typeof raw.totals === 'object' ? raw.totals : {};
  const providerSum = PROVIDERS.reduce(
    (acc, key) => acc + providers[key].totalTokens,
    0,
  );
  const tPeak =
    rawTotals.peakDay && typeof rawTotals.peakDay === 'object'
      ? rawTotals.peakDay
      : null;

  const updatedDate =
    extractIsoDate(raw?.updatedAt) ?? new Date().toISOString().slice(0, 10);
  const scopeNote =
    typeof raw?.scopeNote === 'string' && raw.scopeNote.trim()
      ? raw.scopeNote.trim()
      : 'tokenheat \u00b7 local telemetry';

  const yearsSet = new Set();
  const validDates = [];
  const dailyMap = new Map();
  for (const row of daily) {
    const iso = extractIsoDate(row?.date);
    if (!iso) continue;
    dailyMap.set(iso, row);
    validDates.push(iso);
    if (Number(row.total) > 0) yearsSet.add(Number(iso.slice(0, 4)));
  }
  validDates.sort();

  const endDate =
    extractIsoDate(raw?.window?.end) ??
    (validDates.length > 0 ? validDates[validDates.length - 1] : null) ??
    updatedDate;
  const years = Array.from(yearsSet).sort((a, b) => b - a);
  if (years.length === 0) years.push(Number(endDate.slice(0, 4)));

  return {
    daily,
    dailyMap,
    providers,
    updatedDate,
    endDate,
    years,
    scopeNote,
    totals: {
      totalTokens: Math.max(
        0,
        Number.isFinite(Number(rawTotals.totalTokens))
          ? Number(rawTotals.totalTokens)
          : providerSum,
      ),
      outputTokens: Math.max(0, Number(rawTotals.outputTokens) || 0),
      cacheHitRatePct: Math.max(
        0,
        Math.min(100, Number(rawTotals.cacheHitRatePct) || 0),
      ),
      apiCalls: Math.max(0, Number(rawTotals.apiCalls) || 0),
      activeDays: Math.max(0, Number(rawTotals.activeDays) || 0),
      longestStreakDays: Math.max(0, Number(rawTotals.longestStreakDays) || 0),
      peakDay: {
        date: extractIsoDate(tPeak?.date),
        total: Math.max(0, Number(tPeak?.total ?? tPeak?.tokens ?? 0) || 0),
      },
    },
  };
}

function buildCalendarForView(ledger, viewKey, requestedWeeks) {
  const dailyMap = ledger.dailyMap;
  const cells = [];
  const monthLabels = [];
  const seenMonths = new Set();

  if (viewKey === 'rolling') {
    const weekCount =
      Number.isInteger(requestedWeeks) && requestedWeeks >= 1
        ? Math.min(requestedWeeks, 104)
        : 53;
    const endDay = isoDateToDayNumber(ledger.endDate);
    const endDow = new Date(endDay * MS_PER_DAY).getUTCDay();
    const endSunday = endDay - endDow;
    const startDay = endSunday - (weekCount - 1) * 7;

    let cursor = startDay;
    let col = 0;
    while (cursor <= endDay) {
      for (let row = 0; row < 7; row += 1) {
        const dayNum = cursor + row;
        if (dayNum > endDay) continue;
        const dt = new Date(dayNum * MS_PER_DAY);
        const iso = dt.toISOString().slice(0, 10);
        cells.push({ iso, row, col, entry: dailyMap.get(iso) ?? null });

        const mKey = `${dt.getUTCFullYear()}-${dt.getUTCMonth()}`;
        if (col === 0 && row === 0 && dt.getUTCDate() <= 14) {
          seenMonths.add(mKey);
          monthLabels.push({ col: 0, label: MONTHS[dt.getUTCMonth()] });
        } else if (dt.getUTCDate() === 1 && !seenMonths.has(mKey)) {
          seenMonths.add(mKey);
          const labelCol = row >= 5 ? col + 1 : col;
          monthLabels.push({ col: labelCol, label: MONTHS[dt.getUTCMonth()] });
        }
      }
      cursor += 7;
      col += 1;
    }

    return {
      totalCols: Math.max(1, col),
      cells,
      monthLabels: monthLabels.filter((m) => m.col < col),
      scopeLabel: 'in the last 12 months',
      startIso: dayNumberToIsoDate(startDay),
      endIso: ledger.endDate,
    };
  }

  // Full calendar year view (Jan 1 – Dec 31, 53 columns)
  const year = Number(viewKey);
  const startIso = `${year}-01-01`;
  const endIso = `${year}-12-31`;
  const startDay = isoDateToDayNumber(startIso);
  const endDay = isoDateToDayNumber(endIso);
  const startDow = new Date(startDay * MS_PER_DAY).getUTCDay();
  const gridStart = startDay - startDow;

  let cursor = gridStart;
  let col = 0;
  while (cursor <= endDay) {
    for (let row = 0; row < 7; row += 1) {
      const dayNum = cursor + row;
      if (dayNum < startDay || dayNum > endDay) continue;
      const dt = new Date(dayNum * MS_PER_DAY);
      const iso = dt.toISOString().slice(0, 10);
      cells.push({ iso, row, col, entry: dailyMap.get(iso) ?? null });

      if (dt.getUTCDate() === 1) {
        const month = dt.getUTCMonth();
        if (!seenMonths.has(month)) {
          seenMonths.add(month);
          const labelCol = month === 0 ? col : row >= 5 ? col + 1 : col;
          monthLabels.push({ col: labelCol, label: MONTHS[month] });
        }
      }
    }
    cursor += 7;
    col += 1;
  }

  return {
    totalCols: Math.max(1, col),
    cells,
    monthLabels: monthLabels.filter((m) => m.col < col),
    scopeLabel: `in ${year}`,
    startIso,
    endIso,
  };
}

function getValueForFilter(entry, filter) {
  if (!entry) return 0;
  const raw = filter === 'all' ? entry.total : entry[filter];
  return Math.max(0, Number(raw) || 0);
}

function formatDayReadout(day, filter, ledger) {
  if (!day) return 'tokenheat \u00b7 local telemetry';
  const dateLabel = formatDateFull(day.iso);
  const entry = day.entry;
  const value = getValueForFilter(entry, filter);

  if (!entry || value <= 0) {
    const scope =
      filter === 'all' ? '' : ` for ${ledger.providers[filter].label}`;
    return `${dateLabel} \u2014 No activity${scope}`;
  }

  const calls = Math.max(0, Number(entry.calls) || 0);
  if (filter === 'all') {
    const breakdown = PROVIDERS.filter((k) => (Number(entry[k]) || 0) > 0)
      .sort((a, b) => (Number(entry[b]) || 0) - (Number(entry[a]) || 0))
      .map(
        (k) =>
          `${ledger.providers[k].label} ${formatTokens(Number(entry[k]) || 0)}`,
      )
      .join(' \u00b7 ');
    const callsPart =
      calls > 0 ? ` \u00b7 ${calls.toLocaleString('en-US')} calls` : '';
    return `${dateLabel} \u2014 ${formatTokens(value)} tokens${callsPart}${breakdown ? ` (${breakdown})` : ''}`;
  }

  const providerLabel = ledger.providers[filter].label;
  return `${dateLabel} \u2014 ${formatTokens(value)} ${providerLabel} tokens`;
}

const STYLES = `
:host {
  display: block;
  box-sizing: border-box;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
  --th-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  --th-bg: #ffffff;
  --th-surface: #f6f8fa;
  --th-border: #d0d7de;
  --th-text: #1f2328;
  --th-muted: #656d76;
  --th-muted-soft: #8c959f;
  --th-year-active-bg: #0969da;
  --th-year-active-text: #ffffff;
  --th-year-hover-bg: #f3f4f6;
  --th-pill-active-bg: #1f2328;
  --th-pill-active-text: #ffffff;
  --th-pill-hover-bg: #f3f4f6;
  --th-cell-stroke: rgba(27, 31, 35, 0.06);
  --th-l0: #ebedf0;
  --th-l1: #ffe1a6;
  --th-l2: #ffad5a;
  --th-l3: #ee6a1f;
  --th-l4: #b3330c;
  --th-codex: #2da44e;
  --th-claude: #d97706;
  --th-antigravity: #0969da;
  --th-codex-active: #3fb950;
  --th-claude-active: #f0883e;
  --th-antigravity-active: #58a6ff;
  --th-tooltip-bg: #1f2328;
  --th-tooltip-text: #ffffff;
  --th-focus: #0969da;
}

@media (prefers-color-scheme: dark) {
  :host(:not([theme="light"])) {
    --th-bg: #0d1117;
    --th-surface: #161b22;
    --th-border: #30363d;
    --th-text: #e6edf3;
    --th-muted: #8b949e;
    --th-muted-soft: #6e7681;
    --th-year-active-bg: #1f6feb;
    --th-year-active-text: #ffffff;
    --th-year-hover-bg: #161b22;
    --th-pill-active-bg: #e6edf3;
    --th-pill-active-text: #0d1117;
    --th-pill-hover-bg: #21262d;
    --th-cell-stroke: rgba(255, 255, 255, 0.06);
    --th-l0: #161b22;
    --th-l1: #5a1f0f;
    --th-l2: #a8360f;
    --th-l3: #f2701d;
    --th-l4: #ffc847;
    --th-codex: #3fb950;
    --th-claude: #f0883e;
    --th-antigravity: #58a6ff;
    --th-codex-active: #2da44e;
    --th-claude-active: #d97706;
    --th-antigravity-active: #0969da;
    --th-tooltip-bg: #e6edf3;
    --th-tooltip-text: #0d1117;
    --th-focus: #58a6ff;
  }
}

:host([theme="dark"]) {
  --th-bg: #0d1117;
  --th-surface: #161b22;
  --th-border: #30363d;
  --th-text: #e6edf3;
  --th-muted: #8b949e;
  --th-muted-soft: #6e7681;
  --th-year-active-bg: #1f6feb;
  --th-year-active-text: #ffffff;
  --th-year-hover-bg: #161b22;
  --th-pill-active-bg: #e6edf3;
  --th-pill-active-text: #0d1117;
  --th-pill-hover-bg: #21262d;
  --th-cell-stroke: rgba(255, 255, 255, 0.06);
  --th-l0: #161b22;
  --th-l1: #5a1f0f;
  --th-l2: #a8360f;
  --th-l3: #f2701d;
  --th-l4: #ffc847;
  --th-codex: #3fb950;
  --th-claude: #f0883e;
  --th-antigravity: #58a6ff;
  --th-codex-active: #2da44e;
  --th-claude-active: #d97706;
  --th-antigravity-active: #0969da;
  --th-tooltip-bg: #e6edf3;
  --th-tooltip-text: #0d1117;
  --th-focus: #58a6ff;
}

*, *::before, *::after {
  box-sizing: border-box;
}

.th-card {
  border: 1px solid var(--th-border);
  border-radius: 10px;
  background: var(--th-bg);
  color: var(--th-text);
  padding: 16px 20px;
  min-width: 0;
  max-width: 100%;
}

.th-status {
  margin: 0;
  font-size: 13px;
  color: var(--th-muted);
}

.th-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
  margin-bottom: 10px;
}

.th-heading {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--th-text);
  line-height: 1.3;
}

.th-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.th-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border: 1px solid var(--th-border);
  border-radius: 999px;
  background: var(--th-surface);
  color: var(--th-muted);
  font-family: var(--th-mono);
  font-size: 11px;
  font-weight: 550;
  line-height: 1.4;
  cursor: pointer;
}

.th-pill:hover {
  background: var(--th-pill-hover-bg);
  color: var(--th-text);
}

.th-pill[aria-pressed="true"],
.th-pill[aria-pressed="true"]:hover {
  border-color: var(--th-pill-active-bg);
  background: var(--th-pill-active-bg);
  color: var(--th-pill-active-text);
}

.th-pill:focus-visible,
.th-year-btn:focus-visible,
.th-cell:focus-visible {
  outline: 2px solid var(--th-focus);
  outline-offset: 1px;
}

.th-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
}

.th-dot-codex { background: var(--th-codex); }
.th-dot-claude { background: var(--th-claude); }
.th-dot-antigravity { background: var(--th-antigravity); }
.th-pill[aria-pressed="true"] .th-dot-codex { background: var(--th-codex-active); }
.th-pill[aria-pressed="true"] .th-dot-claude { background: var(--th-claude-active); }
.th-pill[aria-pressed="true"] .th-dot-antigravity { background: var(--th-antigravity-active); }

.th-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 90px;
  gap: 14px;
  align-items: start;
}

@media (max-width: 680px) {
  .th-body {
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
  }
}

.th-matrix-frame {
  position: relative;
  border: 1px solid var(--th-border);
  border-radius: 6px;
  padding: 10px 12px 9px;
  background: var(--th-bg);
  min-width: 0;
}

.th-scroll {
  overflow-x: auto;
  max-width: 100%;
  padding-bottom: 2px;
}

.th-board {
  display: inline-grid;
  align-items: center;
}

.th-month {
  font-size: 10.5px;
  font-weight: 500;
  color: var(--th-muted);
  line-height: 1;
  align-self: end;
  padding-bottom: 3px;
  white-space: nowrap;
}

.th-day {
  font-size: 10px;
  color: var(--th-muted);
  line-height: 1;
}

.th-cell {
  width: 100%;
  height: 100%;
  padding: 0;
  border: 1px solid var(--th-cell-stroke);
  border-radius: 2px;
  cursor: pointer;
  appearance: none;
  background: var(--th-l0);
}

.th-cell:hover,
.th-cell-active {
  outline: 1.5px solid var(--th-text);
  outline-offset: 0.5px;
}

.th-l0 { background: var(--th-l0); }
.th-l1 { background: var(--th-l1); }
.th-l2 { background: var(--th-l2); }
.th-l3 { background: var(--th-l3); }
.th-l4 { background: var(--th-l4); }

.th-tooltip {
  position: absolute;
  z-index: 10;
  pointer-events: none;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--th-tooltip-bg);
  color: var(--th-tooltip-text);
  font-family: var(--th-mono);
  font-size: 11px;
  line-height: 1.35;
  white-space: nowrap;
  max-width: calc(100% - 16px);
  overflow: hidden;
  text-overflow: ellipsis;
  transform: translateY(-100%);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.18);
}

.th-tooltip[hidden] {
  display: none;
}

.th-matrix-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
  margin-top: 8px;
}

.th-readout {
  margin: 0;
  flex: 1 1 240px;
  font-size: 11px;
  color: var(--th-muted);
  line-height: 1.35;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.th-readout-active {
  font-family: var(--th-mono);
  color: var(--th-text);
}

.th-legend {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  color: var(--th-muted);
  flex-shrink: 0;
}

.th-legend > span:first-child { margin-right: 2px; }
.th-legend > span:last-child { margin-left: 2px; }

.th-swatch {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  border: 1px solid var(--th-cell-stroke);
}

.th-year-rail {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

@media (max-width: 680px) {
  .th-year-rail {
    flex-direction: row;
    flex-wrap: wrap;
  }
}

.th-year-btn {
  display: block;
  width: 100%;
  padding: 6px 12px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--th-muted);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
}

@media (max-width: 680px) {
  .th-year-btn {
    width: auto;
    padding: 5px 11px;
  }
}

.th-year-btn:hover {
  background: var(--th-year-hover-bg);
  color: var(--th-text);
}

.th-year-btn[aria-pressed="true"],
.th-year-btn[aria-pressed="true"]:hover {
  background: var(--th-year-active-bg);
  color: var(--th-year-active-text);
  font-weight: 600;
}

.th-bar-wrap {
  margin-top: 12px;
}

.th-bar {
  display: flex;
  gap: 2px;
  height: 4px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--th-l0);
}

.th-bar-seg {
  display: block;
  min-width: 6px;
}

.th-bar-codex { background: var(--th-codex); }
.th-bar-claude { background: var(--th-claude); }
.th-bar-antigravity { background: var(--th-antigravity); }
.th-bar-dim { opacity: 0.2; }

.th-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 16px;
  margin-top: 8px;
}

.th-shares {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  font-size: 11.5px;
  color: var(--th-muted);
}

.th-share {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.th-share strong {
  font-weight: 600;
  color: var(--th-text);
}

.th-share-val {
  font-family: var(--th-mono);
  font-size: 11px;
}

.th-share-dim { opacity: 0.42; }

.th-stats {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--th-muted);
}

.th-stat-val {
  font-family: var(--th-mono);
  font-weight: 600;
  color: var(--th-text);
}

.th-stat-sep {
  color: var(--th-muted-soft);
}
`;

const BaseElement = typeof HTMLElement !== 'undefined' ? HTMLElement : class {};

export class TokenHeatElement extends BaseElement {
  static get observedAttributes() {
    return ['src', 'theme', 'weeks', 'title'];
  }

  constructor() {
    super();
    this._ledger = null;
    this._error = null;
    this._loading = false;
    this._filter = 'all';
    this._view = null; // e.g. '2026' or 'rolling'
    this._selectedIso = null;
    this._hoveredIso = null;
    this._fetchToken = 0;

    if (typeof this.attachShadow === 'function') {
      this._root = this.attachShadow({ mode: 'open' });
      this._styleEl = document.createElement('style');
      this._styleEl.textContent = STYLES;
      this._mountEl = document.createElement('div');
      this._root.append(this._styleEl, this._mountEl);
    }
  }

  get data() {
    return this._ledger;
  }

  set data(value) {
    this._error = null;
    this._loading = false;
    this._ledger = value ? normalizeLedger(value) : null;
    this._view = this._ledger ? String(this._ledger.years[0]) : null;
    this._selectedIso = null;
    this._hoveredIso = null;
    this._render();
  }

  connectedCallback() {
    const src = this.getAttribute('src');
    if (src && !this._ledger) {
      this._loadSrc(src);
    } else {
      this._render();
    }
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'src' && newVal) {
      this._loadSrc(newVal);
      return;
    }
    this._render();
  }

  async _loadSrc(url) {
    const token = ++this._fetchToken;
    this._loading = true;
    this._error = null;
    this._render();

    try {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} loading ${url}`);
      }
      const json = await response.json();
      if (token !== this._fetchToken) return;
      this._ledger = normalizeLedger(json);
      this._view = String(this._ledger.years[0]);
      this._loading = false;
      this._selectedIso = null;
      this._hoveredIso = null;
      this._render();
    } catch (err) {
      if (token !== this._fetchToken) return;
      this._loading = false;
      this._error = err instanceof Error ? err.message : String(err);
      this._render();
    }
  }

  _el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  _render() {
    if (!this._mountEl) return;
    this._mountEl.replaceChildren();

    const card = this._el('div', 'th-card');
    if (this._loading) {
      card.append(this._el('p', 'th-status', 'Loading AI token activity\u2026'));
      this._mountEl.append(card);
      return;
    }
    if (this._error) {
      card.append(
        this._el('p', 'th-status', `Unable to load tokenheat data: ${this._error}`),
      );
      this._mountEl.append(card);
      return;
    }
    if (!this._ledger) {
      card.append(
        this._el(
          'p',
          'th-status',
          'Provide a src attribute or assign .data with a tokenheat ai-usage.json ledger.',
        ),
      );
      this._mountEl.append(card);
      return;
    }

    const ledger = this._ledger;
    const filter = this._filter;
    const activeView = this._view || String(ledger.years[0]);
    const reqWeeksAttr = Number.parseInt(this.getAttribute('weeks') ?? '', 10);
    const reqWeeks =
      Number.isInteger(reqWeeksAttr) && reqWeeksAttr >= 1
        ? reqWeeksAttr
        : undefined;

    const calendar = buildCalendarForView(ledger, activeView, reqWeeks);
    const cellsByIso = new Map(calendar.cells.map((c) => [c.iso, c]));

    // Compute visible summary (accurate for active year/rolling window and provider filter)
    let visibleTokens = 0;
    let visiblePeak = 0;
    const visibleActiveDates = [];
    const visibleValues = [];
    const providerTotals = { codex: 0, claude: 0, antigravity: 0 };

    for (const c of calendar.cells) {
      if (!c.entry) continue;
      for (const k of PROVIDERS) {
        providerTotals[k] += Math.max(0, Number(c.entry[k]) || 0);
      }
      const val = getValueForFilter(c.entry, filter);
      if (val > 0) {
        visibleTokens += val;
        visibleActiveDates.push(c.iso);
        visibleValues.push(val);
        if (val > visiblePeak) visiblePeak = val;
      }
    }

    const coversFullLedger =
      ledger.daily.length === 0 ||
      (ledger.daily[0].date >= calendar.startIso &&
        ledger.daily[ledger.daily.length - 1].date <= calendar.endIso);

    const summary = coversFullLedger
      ? filter === 'all'
        ? {
            totalTokens: ledger.totals.totalTokens,
            cacheHitRatePct: ledger.totals.cacheHitRatePct,
            longestStreakDays: ledger.totals.longestStreakDays,
            outputTokens: ledger.totals.outputTokens,
            peakTotal: ledger.totals.peakDay.total,
            providers: {
              codex: ledger.providers.codex.totalTokens,
              claude: ledger.providers.claude.totalTokens,
              antigravity: ledger.providers.antigravity.totalTokens,
            },
          }
        : {
            totalTokens: ledger.providers[filter].totalTokens,
            cacheHitRatePct: ledger.providers[filter].cacheHitRatePct,
            longestStreakDays: ledger.providers[filter].longestStreakDays,
            outputTokens: ledger.providers[filter].outputTokens,
            peakTotal: ledger.providers[filter].peakDay.total,
            providers: {
              codex: ledger.providers.codex.totalTokens,
              claude: ledger.providers.claude.totalTokens,
              antigravity: ledger.providers.antigravity.totalTokens,
            },
          }
      : {
          totalTokens: visibleTokens,
          cacheHitRatePct:
            filter === 'all'
              ? ledger.totals.cacheHitRatePct
              : ledger.providers[filter].cacheHitRatePct,
          longestStreakDays: computeLongestStreak(visibleActiveDates),
          outputTokens:
            filter === 'all'
              ? calendar.cells.reduce(
                  (acc, c) => acc + (c.entry ? Math.max(0, Number(c.entry.output) || 0) : 0),
                  0,
                )
              : ledger.providers[filter].outputTokens,
          peakTotal: visiblePeak,
          providers: providerTotals,
        };

    const thresholds = computeLogThresholds(
      visibleValues.length > 0
        ? visibleValues
        : ledger.daily.map((d) => getValueForFilter(d, filter)),
    );

    // Header: single sleek row (heading + provider filter pills)
    const header = this._el('div', 'th-header');
    const customTitle = this.getAttribute('title');
    const filterName = filter === 'all' ? '' : ` (${ledger.providers[filter].label})`;
    const headingLabel =
      customTitle && customTitle.trim()
        ? `${customTitle.trim()} \u00b7 ${formatTokens(summary.totalTokens)} tokens`
        : `${formatTokens(summary.totalTokens)} tokens ${calendar.scopeLabel}${filterName}`;
    header.append(this._el('h3', 'th-heading', headingLabel));

    const filterGroup = this._el('div', 'th-filters');
    filterGroup.setAttribute('role', 'group');
    filterGroup.setAttribute('aria-label', 'Filter by AI provider');

    const filterDefs = [
      { key: 'all', label: 'All', dot: null },
      ...PROVIDERS.map((k) => ({
        key: k,
        label: ledger.providers[k].label,
        dot: `th-dot-${k}`,
      })),
    ];

    for (const def of filterDefs) {
      const btn = this._el('button', 'th-pill');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(filter === def.key));
      if (def.dot) {
        const dot = this._el('span', `th-dot ${def.dot}`);
        dot.setAttribute('aria-hidden', 'true');
        btn.append(dot);
      }
      btn.append(this._el('span', null, def.label));
      btn.addEventListener('click', () => {
        this._filter = def.key;
        this._selectedIso = null;
        this._hoveredIso = null;
        this._render();
      });
      filterGroup.append(btn);
    }

    header.append(filterGroup);
    card.append(header);

    // Body: Left = Matrix Frame, Right = Interactive Year Rail
    const body = this._el('div', 'th-body');
    const frame = this._el('div', 'th-matrix-frame');
    const tooltipEl = this._el('div', 'th-tooltip');
    tooltipEl.hidden = true;
    tooltipEl.setAttribute('role', 'tooltip');

    const scroll = this._el('div', 'th-scroll');
    const board = this._el('div', 'th-board');
    board.setAttribute('role', 'grid');
    board.setAttribute('aria-label', `Daily AI token usage ${calendar.scopeLabel}`);

    const cellPx = 10;
    const gapPx = 2.5;
    board.style.gridTemplateColumns = `24px repeat(${calendar.totalCols}, ${cellPx}px)`;
    board.style.gridTemplateRows = `16px repeat(7, ${cellPx}px)`;
    board.style.gap = `${gapPx}px`;

    let lastLabelCol = -10;
    for (const m of calendar.monthLabels) {
      if (m.col - lastLabelCol < 3) continue;
      lastLabelCol = m.col;
      const lbl = this._el('span', 'th-month', m.label);
      lbl.style.gridColumn = `${m.col + 2} / span ${Math.min(3, calendar.totalCols - m.col)}`;
      lbl.style.gridRow = '1';
      board.append(lbl);
    }

    for (const [label, row] of [
      ['Mon', 3],
      ['Wed', 5],
      ['Fri', 7],
    ]) {
      const dayLbl = this._el('span', 'th-day', label);
      dayLbl.style.gridColumn = '1';
      dayLbl.style.gridRow = String(row);
      board.append(dayLbl);
    }

    const readoutEl = this._el('p', 'th-readout');
    readoutEl.setAttribute('aria-live', 'polite');

    const cellButtons = new Map();

    const updateReadout = (hoverButton = null) => {
      const activeIso = this._hoveredIso ?? this._selectedIso;
      const activeDay = activeIso ? cellsByIso.get(activeIso) : null;

      if (activeDay) {
        readoutEl.textContent = formatDayReadout(activeDay, filter, ledger);
        readoutEl.className = 'th-readout th-readout-active';
      } else {
        readoutEl.textContent = 'tokenheat \u00b7 local telemetry';
        readoutEl.className = 'th-readout';
      }

      for (const [iso, btn] of cellButtons) {
        btn.classList.toggle('th-cell-active', Boolean(activeDay && iso === activeDay.iso));
      }

      if (hoverButton && activeDay) {
        const val = getValueForFilter(activeDay.entry, filter);
        const calls = activeDay.entry
          ? Math.max(0, Number(activeDay.entry.calls) || 0)
          : 0;
        const shortDate = `${formatMonthDay(activeDay.iso)}, ${activeDay.iso.slice(0, 4)}`;
        tooltipEl.textContent =
          val > 0
            ? `${shortDate} \u00b7 ${formatTokens(val)} tokens${calls > 0 && filter === 'all' ? ` (${calls.toLocaleString('en-US')} calls)` : ''}`
            : `${shortDate} \u00b7 No activity`;
        tooltipEl.hidden = false;

        const frameRect = frame.getBoundingClientRect();
        const btnRect = hoverButton.getBoundingClientRect();
        const tipW = tooltipEl.offsetWidth || 180;
        const centerX = btnRect.left - frameRect.left + btnRect.width / 2;
        const relY = btnRect.top - frameRect.top - 6;
        const clampedLeft = Math.max(
          8,
          Math.min(frameRect.width - tipW - 8, centerX - tipW / 2),
        );
        tooltipEl.style.left = `${clampedLeft}px`;
        tooltipEl.style.top = `${Math.max(28, relY)}px`;
      } else {
        tooltipEl.hidden = true;
      }
    };

    board.addEventListener('mouseleave', () => {
      this._hoveredIso = null;
      updateReadout(null);
    });

    for (const day of calendar.cells) {
      const value = getValueForFilter(day.entry, filter);
      const level = levelForValue(value, thresholds);
      const aria = formatDayReadout(day, filter, ledger);
      const btn = this._el('button', `th-cell th-l${level}`);
      btn.type = 'button';
      btn.style.gridColumn = String(day.col + 2);
      btn.style.gridRow = String(day.row + 2);
      btn.setAttribute('aria-label', aria);

      btn.addEventListener('mouseenter', () => {
        this._hoveredIso = day.iso;
        updateReadout(btn);
      });
      btn.addEventListener('focus', () => {
        this._hoveredIso = day.iso;
        updateReadout(btn);
      });
      btn.addEventListener('blur', () => {
        if (this._hoveredIso === day.iso) {
          this._hoveredIso = null;
          updateReadout(null);
        }
      });
      btn.addEventListener('click', () => {
        this._selectedIso = this._selectedIso === day.iso ? null : day.iso;
        updateReadout(btn);
      });

      cellButtons.set(day.iso, btn);
      board.append(btn);
    }

    scroll.append(board);

    const matrixFooter = this._el('div', 'th-matrix-footer');
    const legend = this._el('div', 'th-legend');
    legend.setAttribute('aria-hidden', 'true');
    legend.append(this._el('span', null, 'Less'));
    for (let lvl = 0; lvl <= 4; lvl += 1) {
      legend.append(this._el('span', `th-swatch th-l${lvl}`));
    }
    legend.append(this._el('span', null, 'More'));

    matrixFooter.append(readoutEl, legend);
    frame.append(tooltipEl, scroll, matrixFooter);

    // Right-hand interactive Year Rail (`2026`, prior years if any, `Last 12m`)
    const yearRail = this._el('div', 'th-year-rail');
    yearRail.setAttribute('role', 'group');
    yearRail.setAttribute('aria-label', 'Select time window');

    const railOptions = ledger.years
      .slice(0, 3)
      .map((yr) => ({ key: String(yr), label: String(yr) }));
    railOptions.push({ key: 'rolling', label: 'Last 12m' });

    for (const opt of railOptions) {
      const btn = this._el('button', 'th-year-btn', opt.label);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(activeView === opt.key));
      btn.addEventListener('click', () => {
        this._view = opt.key;
        this._selectedIso = null;
        this._hoveredIso = null;
        this._render();
      });
      yearRail.append(btn);
    }

    body.append(frame, yearRail);
    card.append(body);

    // Ultra-slim 4px provider proportional bar + legend + lightweight inline stat strip
    const barWrap = this._el('div', 'th-bar-wrap');
    const bar = this._el('div', 'th-bar');
    bar.setAttribute('aria-hidden', 'true');

    const barDenom = PROVIDERS.reduce(
      (acc, k) => acc + (summary.providers[k] || 0),
      0,
    );

    for (const key of PROVIDERS) {
      const val = summary.providers[key] || 0;
      if (val <= 0 || barDenom <= 0) continue;
      const share = (val / barDenom) * 100;
      const dimmed = filter !== 'all' && filter !== key;
      const seg = this._el(
        'span',
        `th-bar-seg th-bar-${key}${dimmed ? ' th-bar-dim' : ''}`,
      );
      seg.style.width = `${share}%`;
      bar.append(seg);
    }

    const metaRow = this._el('div', 'th-meta-row');
    const shares = this._el('div', 'th-shares');
    for (const key of PROVIDERS) {
      const val = summary.providers[key] || 0;
      const pct = barDenom > 0 ? ((val / barDenom) * 100).toFixed(1) : '0.0';
      const dimmed = filter !== 'all' && filter !== key;
      const item = this._el('span', `th-share${dimmed ? ' th-share-dim' : ''}`);
      const dot = this._el('span', `th-dot th-dot-${key}`);
      dot.setAttribute('aria-hidden', 'true');
      item.append(
        dot,
        this._el('strong', null, ledger.providers[key].label),
        this._el('span', 'th-share-val', `${formatTokens(val)} (${pct}%)`),
      );
      shares.append(item);
    }

    const stats = this._el('div', 'th-stats');
    const statItems = [
      [`${summary.cacheHitRatePct.toFixed(1)}%`, 'cached'],
      [`${summary.longestStreakDays}d`, 'streak'],
      [formatTokens(summary.outputTokens), 'out'],
      [formatTokens(summary.peakTotal), 'peak'],
    ];
    statItems.forEach(([val, lbl], idx) => {
      if (idx > 0) stats.append(this._el('span', 'th-stat-sep', '\u00b7'));
      const pair = this._el('span');
      pair.append(
        this._el('span', 'th-stat-val', val),
        document.createTextNode(` ${lbl}`),
      );
      stats.append(pair);
    });

    metaRow.append(shares, stats);
    barWrap.append(bar, metaRow);
    card.append(barWrap);

    this._mountEl.append(card);
    updateReadout(null);
  }
}

if (
  typeof customElements !== 'undefined' &&
  typeof HTMLElement !== 'undefined' &&
  !customElements.get('token-heat')
) {
  customElements.define('token-heat', TokenHeatElement);
}

export default TokenHeatElement;
