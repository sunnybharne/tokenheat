/**
 * <token-heat> — Zero-dependency Shadow DOM Web Component for tokenheat ledgers.
 *
 * Usage:
 *   <script type="module" src="./token-heat.js"></script>
 *   <token-heat src="./ai-usage.json" theme="auto"></token-heat>
 *
 * Attributes:
 *   - src:   URL to a tokenheat MergedLedger JSON file (`ai-usage.json`)
 *   - theme: "auto" (default) | "light" | "dark"
 *   - weeks: optional grid span (e.g. "26" or "52")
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

function formatDateRange(startIso, endIso) {
  const s = new Date(`${startIso}T00:00:00Z`);
  const e = new Date(`${endIso}T00:00:00Z`);
  const sy = s.getUTCFullYear();
  const ey = e.getUTCFullYear();
  const sm = MONTHS[s.getUTCMonth()];
  const em = MONTHS[e.getUTCMonth()];
  if (sy === ey) return sm === em ? `${em} ${ey}` : `${sm}\u2013${em} ${ey}`;
  return `${sm} ${sy}\u2013${em} ${ey}`;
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
      currentStreakDays: Math.max(0, Number(p.currentStreakDays) || 0),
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
      : 'Local telemetry across Codex, Claude, and Antigravity';

  return {
    daily,
    providers,
    updatedDate,
    scopeNote,
    window: raw?.window ?? null,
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
      currentStreakDays: Math.max(0, Number(rawTotals.currentStreakDays) || 0),
      peakDay: {
        date: extractIsoDate(tPeak?.date),
        total: Math.max(0, Number(tPeak?.total ?? tPeak?.tokens ?? 0) || 0),
      },
    },
  };
}

function buildCalendar(ledger, requestedWeeks) {
  const dailyMap = new Map();
  const validDates = [];
  for (const row of ledger.daily) {
    const iso = extractIsoDate(row?.date);
    if (iso) {
      dailyMap.set(iso, row);
      validDates.push(iso);
    }
  }
  validDates.sort();

  const end =
    extractIsoDate(ledger.window?.end) ??
    (validDates.length > 0 ? validDates[validDates.length - 1] : null) ??
    ledger.updatedDate;

  let weeksCount = 26;
  if (Number.isInteger(requestedWeeks) && requestedWeeks >= 1) {
    weeksCount = Math.min(requestedWeeks, 104);
  } else if (
    Number.isInteger(ledger.window?.weeks) &&
    ledger.window.weeks >= 1
  ) {
    weeksCount = Math.min(ledger.window.weeks, 104);
  }

  const endDay = isoDateToDayNumber(end);
  const endDow = new Date(endDay * MS_PER_DAY).getUTCDay();
  const endSunday = endDay - endDow;
  const startDay = endSunday - (weeksCount - 1) * 7;
  const start = dayNumberToIsoDate(startDay);

  const cells = [];
  const monthLabels = [];
  const seenMonths = new Set();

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
    start,
    end,
    totalCols: Math.max(1, col),
    cells,
    monthLabels: monthLabels.filter((m) => m.col < col),
  };
}

function getValueForFilter(entry, filter) {
  if (!entry) return 0;
  const raw = filter === 'all' ? entry.total : entry[filter];
  return Math.max(0, Number(raw) || 0);
}

function formatDayReadout(day, filter, ledger, isDefault) {
  if (!day) return 'No logged activity';
  const prefix = isDefault ? 'Peak \u00b7 ' : '';
  const dateLabel = formatDateFull(day.iso);
  const entry = day.entry;
  const value = getValueForFilter(entry, filter);

  if (!entry || value <= 0) {
    const scope =
      filter === 'all' ? '' : ` for ${ledger.providers[filter].label}`;
    return `${dateLabel} \u2014 No logged activity${scope}`;
  }

  const calls = Math.max(0, Number(entry.calls) || 0);
  if (filter === 'all') {
    const breakdown = PROVIDERS.filter((k) => (Number(entry[k]) || 0) > 0)
      .sort((a, b) => (Number(entry[b]) || 0) - (Number(entry[a]) || 0))
      .map(
        (k) =>
          `${ledger.providers[k].label}: ${formatTokens(Number(entry[k]) || 0)}`,
      )
      .join(' \u00b7 ');
    const callsPart =
      calls > 0 ? ` \u00b7 ${calls.toLocaleString('en-US')} calls` : '';
    const detailPart = breakdown ? ` (${breakdown})` : '';
    return `${prefix}${dateLabel} \u2014 ${formatTokens(value)} tokens${callsPart}${detailPart}`;
  }

  const providerLabel = ledger.providers[filter].label;
  const dayTotal = Math.max(0, Number(entry.total) || 0);
  if (value >= dayTotal && calls > 0) {
    return `${prefix}${dateLabel} \u2014 ${formatTokens(value)} ${providerLabel} tokens \u00b7 ${calls.toLocaleString('en-US')} calls`;
  }
  if (dayTotal > 0) {
    const sharePct = ((value / dayTotal) * 100).toFixed(1);
    return `${prefix}${dateLabel} \u2014 ${formatTokens(value)} ${providerLabel} tokens \u00b7 ${sharePct}% of day`;
  }
  return `${prefix}${dateLabel} \u2014 ${formatTokens(value)} ${providerLabel} tokens`;
}

const STYLES = `
:host {
  display: block;
  box-sizing: border-box;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
  --th-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  --th-bg: #ffffff;
  --th-surface: #f8fafc;
  --th-border: #e2e8f0;
  --th-text: #0f172a;
  --th-muted: #475569;
  --th-muted-soft: #64748b;
  --th-pill-active-bg: #0f172a;
  --th-pill-active-text: #ffffff;
  --th-pill-hover-bg: #f1f5f9;
  --th-pill-hover-border: #cbd5e1;
  --th-cell-stroke: rgba(15, 23, 42, 0.06);
  --th-l0: #ebedf0;
  --th-l1: #9be9a8;
  --th-l2: #40c463;
  --th-l3: #30a14e;
  --th-l4: #216e39;
  --th-codex: #2da44e;
  --th-claude: #d97706;
  --th-antigravity: #0062b8;
  --th-codex-active: #3fb950;
  --th-claude-active: #f0883e;
  --th-antigravity-active: #58a6ff;
  --th-tooltip-bg: #0f172a;
  --th-tooltip-text: #f8fafc;
  --th-focus: #0969da;
}

@media (prefers-color-scheme: dark) {
  :host(:not([theme="light"])) {
    --th-bg: #0d1117;
    --th-surface: #161b22;
    --th-border: #30363d;
    --th-text: #f0f6fc;
    --th-muted: #8b949e;
    --th-muted-soft: #7d8590;
    --th-pill-active-bg: #f0f6fc;
    --th-pill-active-text: #0d1117;
    --th-pill-hover-bg: #21262d;
    --th-pill-hover-border: #484f58;
    --th-cell-stroke: rgba(240, 246, 252, 0.06);
    --th-l0: #161b22;
    --th-l1: #0e4429;
    --th-l2: #006d32;
    --th-l3: #26a641;
    --th-l4: #39d353;
    --th-codex: #3fb950;
    --th-claude: #f0883e;
    --th-antigravity: #58a6ff;
    --th-codex-active: #2da44e;
    --th-claude-active: #d97706;
    --th-antigravity-active: #0062b8;
    --th-tooltip-bg: #f0f6fc;
    --th-tooltip-text: #0d1117;
    --th-focus: #58a6ff;
  }
}

:host([theme="dark"]) {
  --th-bg: #0d1117;
  --th-surface: #161b22;
  --th-border: #30363d;
  --th-text: #f0f6fc;
  --th-muted: #8b949e;
  --th-muted-soft: #7d8590;
  --th-pill-active-bg: #f0f6fc;
  --th-pill-active-text: #0d1117;
  --th-pill-hover-bg: #21262d;
  --th-pill-hover-border: #484f58;
  --th-cell-stroke: rgba(240, 246, 252, 0.06);
  --th-l0: #161b22;
  --th-l1: #0e4429;
  --th-l2: #006d32;
  --th-l3: #26a641;
  --th-l4: #39d353;
  --th-codex: #3fb950;
  --th-claude: #f0883e;
  --th-antigravity: #58a6ff;
  --th-codex-active: #2da44e;
  --th-claude-active: #d97706;
  --th-antigravity-active: #0062b8;
  --th-tooltip-bg: #f0f6fc;
  --th-tooltip-text: #0d1117;
  --th-focus: #58a6ff;
}

*, *::before, *::after {
  box-sizing: border-box;
}

.th-card {
  position: relative;
  border: 1px solid var(--th-border);
  border-radius: 12px;
  background: var(--th-bg);
  color: var(--th-text);
  padding: 1.2rem 1.3rem;
  min-width: 0;
  max-width: 100%;
}

.th-status {
  margin: 0;
  font-size: 0.85rem;
  color: var(--th-muted);
}

.th-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.85rem 1.25rem;
}

.th-headline {
  min-width: 0;
}

.th-kicker {
  display: block;
  font-size: 0.72rem;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--th-muted-soft);
  margin-bottom: 0.15rem;
}

.th-total {
  display: block;
  font-family: var(--th-mono);
  font-size: 1.2rem;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--th-text);
  line-height: 1.25;
}

.th-sub {
  display: block;
  margin-top: 0.18rem;
  font-size: 0.82rem;
  color: var(--th-muted);
}

.th-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}

.th-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.38rem;
  padding: 0.32rem 0.68rem;
  border: 1px solid var(--th-border);
  border-radius: 999px;
  background: var(--th-surface);
  color: var(--th-muted);
  font-family: var(--th-mono);
  font-size: 0.73rem;
  font-weight: 550;
  line-height: 1.3;
  cursor: pointer;
}

.th-pill:hover {
  border-color: var(--th-pill-hover-border);
  background: var(--th-pill-hover-bg);
  color: var(--th-text);
}

.th-pill[aria-pressed="true"],
.th-pill[aria-pressed="true"]:hover {
  border-color: var(--th-pill-active-bg);
  background: var(--th-pill-active-bg);
  color: var(--th-pill-active-text);
}

.th-pill:focus-visible {
  outline: 2px solid var(--th-focus);
  outline-offset: 2px;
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

.th-bar-wrap {
  margin-top: 0.95rem;
  padding-bottom: 0.95rem;
  border-bottom: 1px solid var(--th-border);
}

.th-bar {
  display: flex;
  gap: 2px;
  height: 8px;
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

.th-shares {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem 1.15rem;
  margin-top: 0.55rem;
  font-size: 0.75rem;
  color: var(--th-muted);
}

.th-share {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
}

.th-share strong {
  font-weight: 600;
  color: var(--th-text);
}

.th-share-pct {
  font-family: var(--th-mono);
  font-size: 0.72rem;
}

.th-share-dim { opacity: 0.42; }

.th-main {
  margin-top: 1rem;
  min-width: 0;
}

.th-grid-frame {
  position: relative;
  border: 1px solid var(--th-border);
  border-radius: 8px;
  padding: 0.75rem 0.9rem 0.65rem;
  background: var(--th-bg);
}

.th-scroll {
  overflow-x: auto;
  max-width: 100%;
  padding: 2px 2px 0.3rem;
}

.th-board {
  display: inline-grid;
  align-items: center;
}

.th-month {
  font-family: var(--th-mono);
  font-size: 0.68rem;
  font-weight: 500;
  color: var(--th-muted-soft);
  line-height: 1;
  align-self: end;
  padding-bottom: 2px;
  white-space: nowrap;
}

.th-day {
  font-family: var(--th-mono);
  font-size: 0.66rem;
  color: var(--th-muted-soft);
  line-height: 1;
}

.th-cell {
  width: 100%;
  height: 100%;
  padding: 0;
  border: 1px solid var(--th-cell-stroke);
  border-radius: 3px;
  cursor: pointer;
  appearance: none;
  background: var(--th-l0);
}

.th-cell:hover,
.th-cell-active {
  outline: 1.5px solid var(--th-text);
  outline-offset: 1px;
}

.th-cell:focus-visible {
  outline: 2px solid var(--th-focus);
  outline-offset: 1px;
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
  padding: 0.32rem 0.58rem;
  border-radius: 6px;
  background: var(--th-tooltip-bg);
  color: var(--th-tooltip-text);
  font-family: var(--th-mono);
  font-size: 0.7rem;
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

.th-readout-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.5rem 1rem;
  margin-top: 0.5rem;
  padding-top: 0.55rem;
  border-top: 1px solid var(--th-border);
}

.th-readout {
  margin: 0;
  flex: 1 1 280px;
  font-family: var(--th-mono);
  font-size: 0.72rem;
  color: var(--th-text);
  line-height: 1.45;
  min-width: 0;
}

.th-legend {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-family: var(--th-mono);
  font-size: 0.68rem;
  color: var(--th-muted-soft);
  flex-shrink: 0;
}

.th-legend > span:first-child {
  margin-right: 2px;
}

.th-legend > span:last-child {
  margin-left: 2px;
}

.th-swatch {
  display: inline-block;
  width: 11px;
  height: 11px;
  border-radius: 2.5px;
  border: 1px solid var(--th-cell-stroke);
}

.th-kpis {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0.6rem;
  list-style: none;
  margin: 0.85rem 0 0;
  padding: 0;
}

@media (max-width: 640px) {
  .th-kpis {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.th-kpis li {
  padding: 0.7rem 0.8rem;
  border: 1px solid var(--th-border);
  border-radius: 8px;
  background: var(--th-surface);
  min-width: 0;
}

.th-kpi-value {
  display: block;
  font-family: var(--th-mono);
  font-size: 0.98rem;
  font-weight: 700;
  color: var(--th-text);
  line-height: 1.25;
}

.th-kpi-label {
  display: block;
  margin-top: 0.16rem;
  font-size: 0.72rem;
  color: var(--th-muted);
  line-height: 1.3;
}

.th-footer {
  margin-top: 0.75rem;
  font-size: 0.72rem;
  color: var(--th-muted-soft);
  line-height: 1.4;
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
    const reqWeeksAttr = Number.parseInt(this.getAttribute('weeks') ?? '', 10);
    const reqWeeks =
      Number.isInteger(reqWeeksAttr) && reqWeeksAttr >= 1
        ? reqWeeksAttr
        : undefined;
    const calendar = buildCalendar(ledger, reqWeeks);
    const cellsByIso = new Map(calendar.cells.map((c) => [c.iso, c]));

    const visibleValues = calendar.cells.map((c) =>
      getValueForFilter(c.entry, filter),
    );
    const thresholds = computeLogThresholds(
      visibleValues.some((v) => v > 0)
        ? visibleValues
        : ledger.daily.map((d) => getValueForFilter(d, filter)),
    );

    const rangeLabel = formatDateRange(calendar.start, calendar.end);
    const activeSummary =
      filter === 'all'
        ? {
            totalTokens: ledger.totals.totalTokens,
            activeDays: ledger.totals.activeDays,
            cacheHitRatePct: ledger.totals.cacheHitRatePct,
            longestStreakDays: ledger.totals.longestStreakDays,
            outputTokens: ledger.totals.outputTokens,
            peakDay: ledger.totals.peakDay,
            subtitle: `across ${ledger.totals.activeDays} active ${ledger.totals.activeDays === 1 ? 'day' : 'days'} \u00b7 ${rangeLabel}`,
          }
        : {
            totalTokens: ledger.providers[filter].totalTokens,
            activeDays: ledger.providers[filter].activeDays,
            cacheHitRatePct: ledger.providers[filter].cacheHitRatePct,
            longestStreakDays: ledger.providers[filter].longestStreakDays,
            outputTokens: ledger.providers[filter].outputTokens,
            peakDay: ledger.providers[filter].peakDay,
            subtitle: `across ${ledger.providers[filter].activeDays} active ${ledger.providers[filter].activeDays === 1 ? 'day' : 'days'} \u00b7 ${ledger.providers[filter].modelFamily} family`,
          };

    // Header + provider filter pills
    const header = this._el('div', 'th-header');
    const headline = this._el('div', 'th-headline');
    const customTitle = this.getAttribute('title');
    if (customTitle && customTitle.trim()) {
      headline.append(this._el('span', 'th-kicker', customTitle.trim()));
    }
    headline.append(
      this._el('span', 'th-total', `${formatTokens(activeSummary.totalTokens)} tokens`),
      this._el('span', 'th-sub', activeSummary.subtitle),
    );

    const filterGroup = this._el('div', 'th-filters');
    filterGroup.setAttribute('role', 'group');
    filterGroup.setAttribute('aria-label', 'Filter by AI provider');

    const filterDefs = [
      { key: 'all', label: `All (${formatTokens(ledger.totals.totalTokens)})`, dot: null },
      ...PROVIDERS.map((k) => ({
        key: k,
        label: `${ledger.providers[k].label} (${formatTokens(ledger.providers[k].totalTokens)})`,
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

    header.append(headline, filterGroup);
    card.append(header);

    // Stacked provider bar + share legend
    const barWrap = this._el('div', 'th-bar-wrap');
    const bar = this._el('div', 'th-bar');
    bar.setAttribute('aria-hidden', 'true');

    const providerSum = PROVIDERS.reduce(
      (acc, k) => acc + ledger.providers[k].totalTokens,
      0,
    );
    const barDenom = providerSum || ledger.totals.totalTokens;

    for (const key of PROVIDERS) {
      const val = ledger.providers[key].totalTokens;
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

    const shares = this._el('div', 'th-shares');
    for (const key of PROVIDERS) {
      const p = ledger.providers[key];
      const pct = barDenom > 0 ? ((p.totalTokens / barDenom) * 100).toFixed(1) : '0.0';
      const dimmed = filter !== 'all' && filter !== key;
      const item = this._el('span', `th-share${dimmed ? ' th-share-dim' : ''}`);
      const dot = this._el('span', `th-dot th-dot-${key}`);
      dot.setAttribute('aria-hidden', 'true');
      item.append(
        dot,
        this._el('strong', null, p.label),
        this._el('span', 'th-share-pct', `${pct}%`),
      );
      shares.append(item);
    }

    barWrap.append(bar, shares);
    card.append(barWrap);

    // Main heatmap grid + floating tooltip + live readout
    const main = this._el('div', 'th-main');
    const frame = this._el('div', 'th-grid-frame');
    const tooltipEl = this._el('div', 'th-tooltip');
    tooltipEl.hidden = true;
    tooltipEl.setAttribute('role', 'tooltip');

    const scroll = this._el('div', 'th-scroll');
    const board = this._el('div', 'th-board');
    board.setAttribute('role', 'grid');
    board.setAttribute('aria-label', `Daily AI token usage (${rangeLabel})`);

    const cellPx = calendar.totalCols > 32 ? 12 : 21;
    const gapPx = calendar.totalCols > 32 ? 3 : 5;
    board.style.gridTemplateColumns = `2.25rem repeat(${calendar.totalCols}, ${cellPx}px)`;
    board.style.gridTemplateRows = `1.2rem repeat(7, ${cellPx}px)`;
    board.style.gap = `${gapPx}px`;

    let lastLabelCol = -10;
    const minColStep = calendar.totalCols > 32 ? 3 : 2;
    for (const m of calendar.monthLabels) {
      if (m.col - lastLabelCol < minColStep) continue;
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

    const fallbackDay =
      (activeSummary.peakDay.date && cellsByIso.get(activeSummary.peakDay.date)) ||
      calendar.cells[calendar.cells.length - 1] ||
      null;
    const readoutEl = this._el('p', 'th-readout');
    readoutEl.setAttribute('aria-live', 'polite');

    const cellButtons = new Map();

    const updateReadout = (hoverButton = null) => {
      const activeIso = this._hoveredIso ?? this._selectedIso;
      const isDefault = !activeIso;
      const activeDay = (activeIso && cellsByIso.get(activeIso)) || fallbackDay;
      const text = formatDayReadout(activeDay, filter, ledger, isDefault);
      readoutEl.textContent = text;

      for (const [iso, btn] of cellButtons) {
        const isActive = !isDefault && activeDay && iso === activeDay.iso;
        btn.classList.toggle('th-cell-active', Boolean(isActive));
      }

      if (hoverButton && activeDay) {
        const val = getValueForFilter(activeDay.entry, filter);
        const calls = activeDay.entry ? Math.max(0, Number(activeDay.entry.calls) || 0) : 0;
        const shortDate = `${formatMonthDay(activeDay.iso)}, ${activeDay.iso.slice(0, 4)}`;
        const tipText =
          val > 0
            ? `${shortDate} \u00b7 ${formatTokens(val)} tokens${calls > 0 && filter === 'all' ? ` (${calls.toLocaleString('en-US')} calls)` : ''}`
            : `${shortDate} \u00b7 No activity`;
        tooltipEl.textContent = tipText;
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
        tooltipEl.style.top = `${Math.max(30, relY)}px`;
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
      const aria = formatDayReadout(day, filter, ledger, false);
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

    const readoutRow = this._el('div', 'th-readout-row');
    const legend = this._el('div', 'th-legend');
    legend.setAttribute('aria-hidden', 'true');
    legend.append(this._el('span', null, 'Less'));
    for (let lvl = 0; lvl <= 4; lvl += 1) {
      legend.append(this._el('span', `th-swatch th-l${lvl}`));
    }
    legend.append(this._el('span', null, 'More'));

    readoutRow.append(readoutEl, legend);
    frame.append(tooltipEl, scroll, readoutRow);
    main.append(frame);

    // 4 live KPI cards
    const kpiList = this._el('ul', 'th-kpis');
    kpiList.setAttribute('aria-label', 'AI token usage summary metrics');
    const hasPeak = Boolean(
      activeSummary.peakDay.date && activeSummary.peakDay.total > 0,
    );
    const kpis = [
      { value: `${activeSummary.cacheHitRatePct.toFixed(1)}%`, label: 'Cache hit rate' },
      { value: `${activeSummary.longestStreakDays}d`, label: 'Longest streak' },
      hasPeak
        ? {
            value: formatTokens(activeSummary.peakDay.total),
            label: `Peak \u00b7 ${formatMonthDay(activeSummary.peakDay.date)}`,
          }
        : { value: '0', label: 'Peak day' },
      { value: formatTokens(activeSummary.outputTokens), label: 'Output tokens' },
    ];

    for (const kpi of kpis) {
      const li = this._el('li');
      li.append(
        this._el('span', 'th-kpi-value', kpi.value),
        this._el('span', 'th-kpi-label', kpi.label),
      );
      kpiList.append(li);
    }

    main.append(kpiList);
    card.append(main);

    // Footer scope note
    const updatedText = `${formatMonthDay(ledger.updatedDate)}, ${ledger.updatedDate.slice(0, 4)}`;
    card.append(
      this._el(
        'div',
        'th-footer',
        `${ledger.scopeNote} \u00b7 Updated ${updatedText}.`,
      ),
    );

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
