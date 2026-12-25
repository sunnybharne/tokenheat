# Privacy & Security Guarantee

`tokenheat` is built on an **allowlist-only, serverless, Git-native** model. There is no third-party server, no account signup, no background telemetry, and no network request during local scanning. Your own Git repository is the only storage layer, and every JSON file written to disk is gated by a strict allowlist serializer and automated privacy audit.

---

## 1. What Can Leave Your Machine (Strict Allowlist)

`tokenheat` does not rely on stripping sensitive strings from raw transcripts. Every machine shard (`machines/m_<10hex>.json`) and merged ledger (`ai-usage.json`) is constructed strictly from fixed key allowlists in [`src/schema.mjs`](../src/schema.mjs). Any key outside these sets is dropped by sanitization and rejected by validation.

### Per-Machine Shard (`machines/m_<10hex>.json`)

| Scope | Allowed Field | Type / Format | Purpose |
| --- | --- | --- | --- |
| Shard | `schemaVersion` | `1` | Schema compatibility |
| Shard | `parserVersion` | Semver string (e.g. `"0.1.0"`) | Parser provenance |
| Shard | `machineId` | `m_<10 lowercase hex>` | Conflict-free per-machine shard filename |
| Shard | `sourceKind` | `"local"` | Local telemetry provenance |
| Shard | `timezone` | IANA / UTC string (e.g. `"UTC"`) | Calendar-day bucketing reference |
| Shard | `updatedAt` | ISO-8601 timestamp | Last scan timestamp |
| Shard | `days` | Map of `YYYY-MM-DD` → `{ codex?, claude?, antigravity? }` | Daily aggregate counters |
| ProviderDay | `inputUncached` | Non-negative safe integer | Uncached input tokens |
| ProviderDay | `inputCached` | Non-negative safe integer | Prompt-cache read tokens |
| ProviderDay | `cacheWrite` | Non-negative safe integer | Prompt-cache creation tokens |
| ProviderDay | `output` | Non-negative safe integer | Total output tokens (includes `thinking`) |
| ProviderDay | `thinking` | Non-negative safe integer | Reasoning/thinking subset of `output` |
| ProviderDay | `total` | Non-negative safe integer | `max(provided, inputUncached + inputCached + cacheWrite + output)` |
| ProviderDay | `calls` | Non-negative safe integer | Deduplicated API/model turns |
| ProviderDay | `sessions` | Non-negative safe integer | Distinct sessions active that day |
| ProviderDay | `sessionHashes` | Sorted array of 8-char lowercase hex strings | Cross-machine dedup & monotonic history guard |

### Merged Ledger (`ai-usage.json`)

The merged ledger (`ALLOWED_LEDGER_KEYS`) stores only `schemaVersion`, `updatedAt`, `scopeNote`, `window` (`{ start, end, weeks }`), `machines`, `totals`, `providers` (`codex`, `claude`, `antigravity`), and `daily` rows (`{ date, total, codex, claude, antigravity, calls, output }`). Session hashes are **not** included in `ai-usage.json`.

---

## 2. What Never Leaves Your Machine

| Category | Explicitly Excluded & Actively Rejected |
| --- | --- |
| **Prompts & Responses** | User prompts, assistant outputs, system prompts, tool calls/arguments, conversation titles |
| **Repositories & Projects** | Git repo names, project names, workspace names, branch names, source code |
| **Filesystem Paths** | Home directories, working directories (`cwd`), file paths, local tool dirs (`.codex`, `.claude`, `.gemini`, `Application Support/Claude`) |
| **Identity & Network** | Local OS username, OS hostname (`.local`, `.ts.net`), email addresses, IPv4 addresses, MAC addresses |
| **Models & Billing** | Model identifiers/codenames, USD cost estimates, invoices, billing fields, payment cards |
| **Secrets & Credentials** | API keys, GitHub/AWS/Slack token prefixes, `Bearer` tokens, JWTs, private key headers, cookies, passwords |

### Three-Layer Runtime Enforcement

Every `tokenheat scan`, `tokenheat render`, and `tokenheat audit` runs three independent layers before any file is written:

1. **Allowlist projection (`sanitizeMachineShard` / `sanitizeProviderDay` in [`src/schema.mjs`](../src/schema.mjs))**: Copies only allowlisted keys, coerces all counters to non-negative safe integers, and keeps only `/^[0-9a-f]{8}$/` session hashes.
2. **Strict schema & PII audit (`validateMachineShard`, `validateMergedLedger`, `auditPrivacy` in [`src/schema.mjs`](../src/schema.mjs))**: Rejects any unknown key, 42 forbidden key names (`path`, `cwd`, `repo`, `project`, `prompt`, `hostname`, `username`, `cost`, `billing`, `secret`, `apiKey`, `email`, etc.), and 7 sensitive value regexes (filesystem paths, email addresses, secret token prefixes, Bearer tokens, currency amounts, `.local`/`.ts.net` hostnames, IPv4 addresses).
3. **Host-environment leak gate (`runPrivacyAudit` in [`src/cli.mjs`](../src/cli.mjs))**: Inspects the exact serialized JSON string for local tool directory names, private key headers, JWTs, and live runtime matches against `os.homedir()`, `os.hostname()`, and `os.userInfo().username`. `tokenheat scan` and `tokenheat render` abort before writing to disk if any check fails.

---

## 3. One-Way Salted Identifiers

`tokenheat` uses SHA-256 via Node's built-in `node:crypto` so machine and session IDs support conflict-free sharding and deduplication without exposing raw system details:

- **`machineId`** (`resolveMachineId` → `computeMachineId`): `m_` + first 10 hex characters of `SHA-256(salt + "\0" + hostname + "\0" + platform + "\0" + arch + "\0" + homedir)`. Raw hostnames, usernames, and home paths are never written to disk.
- **`sessionHashes`** (`hashSessionId`): First 8 hex characters of `SHA-256(salt + "\0" + rawSessionId)`. Used exclusively to deduplicate overlapping sessions across machines and preserve monotonic history when local logs are purged.
- **Custom salt**: Pass `--salt <secret>` or set `TOKENHEAT_SALT` in your environment to domain-separate your machine and session hashes with your own private salt. Keep the same salt across runs on a machine so `machineId` and `sessionHashes` stay stable.

---

## 4. Read-Only Local Access

- Codex JSONL / `.jsonl.zst` files and Claude JSONL transcripts are opened read-only and never modified.
- SQLite databases (`~/.codex/state_5.sqlite`, `~/.gemini/antigravity/conversations/*.db`, `~/.gemini/antigravity-cli/conversations/*.db`) are opened strictly read-only via built-in `node:sqlite` (`new DatabaseSync(path, { readOnly: true })`).
- Local scanning requires **zero runtime npm dependencies** (`dependencies: {}`) and performs **zero network requests**.

---

## 5. GitHub Camo-Safe Static SVGs

`ai-usage-light.svg` and `ai-usage-dark.svg` contain only static vector markup and system font stacks:

- Zero `<script>` tags or event handlers
- Zero external URLs, remote fonts, or tracking pixels
- Aggregate daily totals only — never individual sessions or timestamps

---

## 6. Audit Before You Commit

Inspect the exact JSON payload and run all privacy checks locally before touching Git:

```bash
# Scan local telemetry in memory, print sanitized JSON to stdout, and print privacy report to stderr
npx github:sunnybharne/tokenheat audit

# Pipe clean JSON straight to jq
npx github:sunnybharne/tokenheat audit --quiet | jq .

# Audit any existing shard or ledger file on disk (exits non-zero on any violation)
npx github:sunnybharne/tokenheat audit --file tokenheat/ai-usage.json
```

Example sanitized `MachineShard` output:

```json
{
  "schemaVersion": 1,
  "parserVersion": "0.1.0",
  "machineId": "m_3a9f1c0b42",
  "sourceKind": "local",
  "timezone": "UTC",
  "updatedAt": "2026-12-18T12:00:00.000Z",
  "days": {
    "2026-12-18": {
      "codex": {
        "inputUncached": 420100,
        "inputCached": 18450000,
        "cacheWrite": 0,
        "output": 195400,
        "thinking": 84200,
        "total": 19065500,
        "calls": 64,
        "sessions": 3,
        "sessionHashes": ["1a2b3c4d", "5e6f7081", "9a0b1c2d"]
      }
    }
  }
}
```
