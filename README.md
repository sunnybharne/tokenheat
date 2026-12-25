<div align="center">

# tokenheat

**GitHub-style daily AI token contribution graph for Codex, Claude, and Antigravity.**

Commits don't show the whole picture anymore. Show your daily Codex, Claude, and Antigravity token activity right on your GitHub profile and personal site — 100% serverless, zero third-party SaaS, zero PII.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="examples/ai-usage-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="examples/ai-usage-light.svg">
  <img src="examples/ai-usage-light.svg" alt="tokenheat demo AI token contribution heatmap across Codex, Claude, and Antigravity" width="100%">
</picture>

<sub>Zero runtime dependencies · Node.js &gt;= 22.15 · Static Camo-safe SVGs · Drop-in <code>&lt;token-heat&gt;</code> Web Component · MIT License</sub>

</div>

---

## Set It Up

You need three things on each computer:

- [Node.js](https://nodejs.org) 22.15 or newer, and Git
- a GitHub login that Git can use (`gh auth login` sets one up)
- one public GitHub repo for the card; use `<you>/<you>` to show it on your profile

Then run this **once on each computer**:

```bash
npx github:sunnybharne/tokenheat daily --repo <you>/<you>
```

It says what it will do and asks before it starts. Then it counts this computer's use, puts the card in that repo's `README.md`, and turns on the daily run.

### What happens every day

- It runs at 21:00. If the computer was off or asleep, it runs when the computer is back on.
- Each computer sends only its own file of dates, tool names and token counts. The card adds them all up.
- Days already counted stay, even after Claude Code deletes its old logs.
- The daily run uses a copy in `~/.tokenheat`. It never downloads new code by itself.

| To do this | Run `npx github:sunnybharne/tokenheat daily` with |
| --- | --- |
| See if it is on and how the last run went | `--status` |
| Run it now | `--run` |
| Change the time | `--at 08:30` |
| Keep the card on its own branch | `--branch tokenheat-data` |
| Stop it | `--off` |
| Update to the newest version | nothing extra; run it again |

macOS uses a LaunchAgent and Windows uses Task Scheduler. On Linux, it prints two lines for you to add with `crontab -e`.

### Run it by hand

Inside a clone of your repo:

```bash
npx github:sunnybharne/tokenheat init                      # add the GitHub Action and README markers
npx github:sunnybharne/tokenheat audit                     # see exactly what would be public
npx github:sunnybharne/tokenheat scan --readme README.md   # count, draw the card, update README.md
git add .github/workflows/tokenheat.yml tokenheat README.md
git commit -m "feat: add tokenheat AI activity graph"
git push
```

`npx github:sunnybharne/tokenheat doctor` checks Node, finds your logs, and warns if Claude Code is about to delete old ones.

---

## How It Works (Why Local Telemetry?)

Consumer AI subscriptions (ChatGPT Plus/Pro, Claude Pro/Max, Google AI Pro/Ultra) do **not** expose a public API or web export returning daily historical token counts — web portals only display rolling quota percentages. Local agent telemetry is the only exact, verifiable source of daily token activity, and `tokenheat` parses all three flagship coding agents read-only with forensic deduplication:

| Provider | Local Telemetry Sources (Read-Only) | Forensic Deduplication & Retention Guarantees |
| --- | --- | --- |
| **Codex** (OpenAI) | `~/.codex/sessions`, `~/.codex/archived_sessions` (`.jsonl` + `.jsonl.zst` via built-in `zlib.zstdDecompressSync`), `~/.codex/state_5.sqlite` (`CODEX_HOME` respected), plus `~/.pi/agent/sessions` | Uses `thread_spawn_edges` + UUIDv7 `turn_id` timestamps to eliminate legacy forked-subagent parent-total double counting; recovers resume-reset segments, pruned pre-compaction deltas, and unmatched `token_usage_record` compactions; skips synthetic compaction estimates; reads logs of any size in pieces. |
| **Claude** (Anthropic) | `~/.claude/projects/**/*.jsonl` (including `/subagents/`) + Claude Desktop Cowork `local-agent-mode-sessions/**/*.jsonl` (macOS/Linux/Windows, excluding `audit.jsonl`) | Deduplicates streaming chunks across all files by `(message.id, requestId)` keeping the finalized max `output_tokens`; excludes `<synthetic>` placeholder rows; captures full input, cache-read, cache-write, output, and thinking tokens; survives Claude Code's default 30-day `cleanupPeriodDays` purge via monotonic Git shard merging (`tokenheat doctor` warns if retention is `<= 30` days). |
| **Antigravity** (Google) | `~/.gemini/antigravity/conversations/*.db` + `~/.gemini/antigravity-cli/conversations/*.db`, plus Antigravity run from T3 Code (`~/.t3/userdata/providers/antigravity`), via built-in `node:sqlite` (`{ readOnly: true }`) | 100% offline zero-dependency protobuf wire decoder (no running language-server RPC required); merges `gen_metadata` and `steps.metadata` on `response_id` without double counting; recovers `CHECKPOINT` compaction calls and exact step timestamps; decodes uncached input, cache read, cache write, output, and thinking tokens. |

> **Honest accounting:** `thinking` tokens are tracked as a subset of `output` (`total = inputUncached + inputCached + cacheWrite + output`). Because agentic coding sessions routinely achieve 85–95% prompt cache hit rates, every rendered graph displays **Cache hit %** and **Output tokens** alongside total tokens.

---

## GitHub Profile `README.md` Embed

### 1. Light & Dark `<picture>` Markup

`tokenheat init` inserts `<!-- TOKENHEAT:START -->` and `<!-- TOKENHEAT:END -->` markers into your `README.md`, and `tokenheat scan --readme README.md` (or the GitHub Action) keeps the modern GitHub dark/light `<picture>` block automatically up to date:

```html
<!-- TOKENHEAT:START -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="tokenheat/ai-usage-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="tokenheat/ai-usage-light.svg">
  <img src="tokenheat/ai-usage-light.svg" alt="Daily AI coding token activity across Codex, Claude, and Antigravity" width="100%">
</picture>
<!-- TOKENHEAT:END -->
```

Generated SVGs are **100% static and GitHub Camo-safe** — zero `<script>` tags, zero event handlers, zero external fonts or URLs, matching GitHub's native full-year 53-week contribution density (`890×236px`, `10×10px` `rx="2"` tiles, right-hand Year Rail, inline stat strip, and slim `4px` 3-provider share bar; optional compact `26`-week mode).

### 2. GitHub Action (`.github/workflows/tokenheat.yml`)

Use the built-in composite action `sunnybharne/tokenheat@main` to merge all committed `machines/*.json` shards and regenerate `ai-usage.json` + dark/light SVGs automatically on every push:

```yaml
name: Update tokenheat graph

on:
  push:
    branches: [main]
    paths:
      - 'tokenheat/machines/*.json'
  workflow_dispatch:

permissions:
  contents: write

jobs:
  render:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Render tokenheat SVGs and ledger
        uses: sunnybharne/tokenheat@main
        with:
          data-dir: tokenheat/machines
          output-dir: tokenheat
          readme-path: README.md
          weeks: '52'

      - name: Commit updated graph
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add "tokenheat/ai-usage.json" "tokenheat/ai-usage-light.svg" "tokenheat/ai-usage-dark.svg" README.md
          git diff --cached --quiet || git commit -m "chore(tokenheat): update AI token heatmap"
          git push
```

<details>
<summary>Action inputs &amp; outputs (<code>action.yml</code>)</summary>

| Input | Default | Description |
| --- | --- | --- |
| `data-dir` | `tokenheat/machines` | Directory of `m_*.json` shards or path to `ai-usage.json` |
| `output-dir` | `tokenheat` | Output directory for `ai-usage-light.svg`, `ai-usage-dark.svg` (and default `ai-usage.json`) |
| `ledger-path` | `<output-dir>/ai-usage.json` | Optional explicit path for merged `ai-usage.json` |
| `readme-path` | `''` | Optional `README.md` containing `TOKENHEAT:START/END` markers |
| `weeks` | `'52'` | Heatmap window in weeks (`52` full-year default, or `26` compact rolling window) |
| `year` | `''` | Optional 4-digit calendar year override (defaults to latest active year) |
| `link-url` | `''` | Optional URL wrapping the README `<picture>` block |
| `title` | `''` | Optional custom SVG header title |
| `badge` | `''` | Optional custom SVG header badge |
| `scope-note` | `''` | Optional custom `scopeNote` stored in `ai-usage.json` |
| `node-version` | `'24'` | Node.js version (`>=22.15.0`) |

**Outputs:** `ledger-path`, `light-svg`, `dark-svg`.

</details>

---

## Multi-Machine Sync

Working across multiple computers (for example, a Mac mini at your desk and a MacBook Pro on the road) works out of the box with **zero merge conflicts**:

```text
tokenheat/
├── machines/
│   ├── m_8f3a91c204.json   ← Machine A writes exclusively here
│   └── m_4c7e02b911.json   ← Machine B writes exclusively here
├── ai-usage.json           ← Merged canonical ledger (deduped across machines)
├── ai-usage-light.svg
└── ai-usage-dark.svg
```

- **Disjoint per-machine shards:** Each machine hashes its local system seed into a deterministic anonymous ID (`m_<10 lowercase hex>`) and updates only `machines/m_<id>.json`. Running `git pull --rebase && git push` from any machine never collides with another machine's shard.
- **Cross-machine deduplication:** `mergeShards()` compares salted 8-char `sessionHashes` per `(date, provider)`, so synced or copied session directories are never double-counted.
- **Monotonic history preservation:** Before updating a shard, `mergeMonotonic()` preserves previously recorded days and sessions — even if Claude Code's 30-day cleanup or an OS reinstall removes old local logs.
- **Daily sync:** [`tokenheat daily`](#set-it-up) keeps every computer up to date by itself.

### Keep Your GitHub Commit Graph Clean (Optional Orphan Branch)

GitHub only counts commits on a repository's **default branch** toward your personal commit graph. If you want automated token syncs without inflating your GitHub green squares:

1. Create an orphan data branch once:
   ```bash
   git checkout --orphan tokenheat-data
   git rm -rf . && mkdir -p tokenheat/machines && touch tokenheat/machines/.gitkeep
   git add tokenheat/machines/.gitkeep && git commit -m "chore: init tokenheat-data"
   git push -u origin tokenheat-data
   git checkout main
   ```
2. Push per-machine shards (`tokenheat scan --no-svg`) to `tokenheat-data`, configure your workflow with `branches: [tokenheat-data]` (or `npx github:sunnybharne/tokenheat init --branch tokenheat-data`), and point your `main` `README.md` `<picture>` `srcset` URLs at `https://raw.githubusercontent.com/<user>/<user>/tokenheat-data/tokenheat/ai-usage-{dark,light}.svg`.

---

## Personal Website Embed

Drop two lines of HTML into any static or framework site (Next.js, Astro, Hugo, Eleventy, plain HTML) to render an interactive Shadow DOM heatmap directly from your `ai-usage.json`:

```html
<script type="module" src="https://cdn.jsdelivr.net/gh/sunnybharne/tokenheat@main/web/token-heat.js"></script>
<token-heat src="./ai-usage.json" theme="auto"></token-heat>
```

> You can also self-host `web/token-heat.js` locally or import `tokenheat/web`.

**Interactive features:** GitHub-native 53-week full-year density with interactive right-hand Year Rail (`2026` / prior years / `Last 12m`), `All | Codex | Claude | Antigravity` provider filter pills, clamped floating hover tooltip + mobile tap readout, slim `4px` provider share bar, and inline stat strip.

| Attribute / Property | Values | Description |
| --- | --- | --- |
| `src` | URL string | Path or raw GitHub URL to `ai-usage.json` |
| `theme` | `"auto"` (default) \| `"light"` \| `"dark"` | Syncs with `prefers-color-scheme` or forces a theme |
| `weeks` | `"26"` \| `"52"` | Optional grid span override |
| `title` | string | Optional heading override |
| `el.data` *(JS property)* | `MergedLedger` object | Pass parsed ledger JSON directly without `fetch()` |

---

## Privacy Guarantee

Every shard and merged ledger passes a strict **allowlist-only sanitizer** (`src/schema.mjs`) and a **host-environment privacy gate** (`src/cli.mjs`) before anything can be written to disk. Read the full specification in **[`docs/PRIVACY.md`](docs/PRIVACY.md)**.

| Always Allowed (Strict Allowlist) | Always Excluded & Blocked (`tokenheat audit`) |
| --- | --- |
| `YYYY-MM-DD` calendar dates & IANA/UTC timezone | Prompts, assistant replies, tool arguments, chat titles |
| Non-negative integer token, call, and session counters (`inputUncached`, `inputCached`, `cacheWrite`, `output`, `thinking`, `total`, `calls`, `sessions`) | Repository names, project/workspace names, git branches |
| Salted 10-hex `machineId` (`m_<10hex>`) | Filesystem paths, `cwd`, home directories, `.codex`/`.claude`/`.gemini` paths |
| Salted 8-hex `sessionHashes` (shards only; omitted from `ai-usage.json`) | OS hostnames (`.local`, `.ts.net`), usernames, emails, IPv4 addresses |
| `schemaVersion`, `parserVersion`, `sourceKind`, `updatedAt` | Model codenames, USD costs, invoices, billing/card info, API keys, JWTs, private keys |

Run `npx github:sunnybharne/tokenheat audit` at any time to inspect the exact sanitized JSON on stdout and verify a clean pass on stderr (exits `1` on any violation). Pass `--salt <secret>` or set `TOKENHEAT_SALT` to use a private hash salt.

---

## CLI Reference

| Command | Purpose & Key Flags |
| --- | --- |
| `tokenheat daily` | Count this computer every day and keep the card on GitHub up to date. Run once per computer.<br>Flags: `--repo <owner/name>`, `--branch <name>`, `--at <HH:MM=21:00>`, `-o, --out <dir=tokenheat>`, `-y, --yes`, `--status`, `--run`, `--off` |
| `tokenheat init` | Scaffold workflow, shard directory, and `README.md` markers.<br>Flags: `--repo <path>`, `-o, --out <dir=tokenheat>`, `--weeks <26\|52>`, `--branch <name=main>`, `--force` |
| `tokenheat audit` | Print exact sanitized shard JSON to stdout + run privacy audit to stderr (exit `1` on leak).<br>Flags: `--file <path>`, `--salt <str>`, `--timezone <iana>`, `--machine-id <id>`, `--quiet` |
| `tokenheat scan` | Scan local Codex/Claude/Antigravity logs, monotonically merge shard, rebuild `ai-usage.json`, render SVGs, and optionally update `README.md`.<br>Flags: `-o, --out <dir=tokenheat>`, `--machines-dir <dir>`, `--ledger <path>`, `--svg-dir <dir>`, `--weeks <52\|26>`, `--year <YYYY>`, `--readme <path>`, `--link <url>`, `--title <text>`, `--badge <text>`, `--scope-note <text>`, `--salt <str>`, `--timezone <iana>`, `--machine-id <id>`, `--no-svg`, `--json` |
| `tokenheat render` | Merge a `machines/` directory or read an existing `ai-usage.json`, write dark/light SVGs, and optionally update `README.md`.<br>Flags: `-i, --input <path>` *(required)*, `-o, --out <dir=.>`, `--ledger <path>`, `--weeks <52\|26>`, `--year <YYYY>`, `--readme <path>`, `--link <url>`, `--title <text>`, `--badge <text>`, `--scope-note <text>`, `--json` |
| `tokenheat doctor` | Check Node `>=22.15.0`, `node:sqlite`, `zlib.zstdDecompressSync`, local provider directories, and Claude `cleanupPeriodDays` retention.<br>Flags: `--json` |

---

## License

[MIT](LICENSE) © 2026 Sunny Bharne
