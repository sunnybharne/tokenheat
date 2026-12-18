import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  DailyBucketAccumulator,
  createDayFormatter,
  parseIsoMs,
  safeMtimeMs,
  toInt,
  walkFiles,
} from './common.mjs';

/**
 * Returns default platform-appropriate Claude Desktop Cowork directories.
 * @param {string} home
 * @returns {string[]}
 */
function defaultCoworkDirs(home) {
  const dirs = [
    join(home, 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions'),
    join(home, '.config', 'Claude', 'local-agent-mode-sessions'),
  ];
  if (process.env.APPDATA) {
    dirs.push(join(process.env.APPDATA, 'Claude', 'local-agent-mode-sessions'));
  }
  return dirs;
}

/**
 * Forensic parser for local Claude transcripts:
 * - Claude Code (`~/.claude/projects/**\/*.jsonl`, including subagents)
 * - Claude Desktop Cowork (`~/Library/Application Support/Claude/local-agent-mode-sessions/**\/*.jsonl`,
 *   excluding `audit.jsonl`)
 *
 * Deduplicates streaming chunks across all files by `(message.id, requestId)` keeping the
 * highest `output_tokens` (final streaming chunk), excludes `<synthetic>` placeholder rows,
 * and captures `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`,
 * `output_tokens`, and `output_tokens_details.thinking_tokens`.
 *
 * @param {{
 *   homeDir?: string,
 *   claudeProjectsDir?: string,
 *   coworkDirs?: string[],
 *   salt?: string,
 *   timezone?: string,
 * }} [options={}]
 * @returns {Record<string, import('../schema.mjs').ProviderDay>}
 */
export function parseClaude(options = {}) {
  const home = options.homeDir || homedir();
  const projectsDir = options.claudeProjectsDir || join(home, '.claude', 'projects');
  const coworkDirs = Array.isArray(options.coworkDirs)
    ? options.coworkDirs
    : defaultCoworkDirs(home);

  const formatDay = createDayFormatter(options.timezone);
  const acc = new DailyBucketAccumulator(options.salt || '');

  /** @type {string[]} */
  const allFiles = [];
  const projFiles = walkFiles(projectsDir, (name) => name.endsWith('.jsonl'));
  for (const fp of projFiles) allFiles.push(fp);

  for (const cdir of coworkDirs) {
    const coworkFiles = walkFiles(
      cdir,
      (name) => name.endsWith('.jsonl') && name !== 'audit.jsonl',
    );
    for (const fp of coworkFiles) allFiles.push(fp);
  }

  // Deduplicate streaming chunks & cross-file copies by (message.id, requestId).
  /** @type {Map<string, {
   *   sessionId: string,
   *   tsMs: number | null,
   *   inputUncached: number,
   *   inputCached: number,
   *   cacheWrite: number,
   *   output: number,
   *   thinking: number,
   * }>} */
  const seenCalls = new Map();

  for (const fp of allFiles) {
    let text;
    try {
      text = readFileSync(fp, 'utf8');
    } catch {
      continue;
    }

    const fallbackSid = basename(fp, '.jsonl');
    const fallbackMtime = safeMtimeMs(fp);
    const lines = text.split('\n');

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line || line.charCodeAt(0) === 13) continue;
      if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || obj.type !== 'assistant') continue;

      const msg = obj.message;
      if (!msg || typeof msg !== 'object') continue;

      const usage = msg.usage;
      if (!usage || typeof usage !== 'object') continue;

      const model = typeof msg.model === 'string' ? msg.model : 'unknown';
      if (model === '<synthetic>') continue;

      const mid = typeof msg.id === 'string' && msg.id.length > 0 ? msg.id : null;
      const rid = typeof obj.requestId === 'string' && obj.requestId.length > 0 ? obj.requestId : null;
      const key =
        mid || rid
          ? `${mid ?? ''}\0${rid ?? ''}`
          : typeof obj.uuid === 'string' && obj.uuid.length > 0
            ? `uuid:${obj.uuid}`
            : `row:${fp}:${i}`;

      const sid =
        typeof obj.sessionId === 'string' && obj.sessionId.length > 0
          ? obj.sessionId
          : fallbackSid;
      const tsMs = parseIsoMs(obj.timestamp) ?? fallbackMtime;

      const inputUncached = toInt(usage.input_tokens);
      const inputCached = toInt(usage.cache_read_input_tokens);
      const cacheWrite = toInt(usage.cache_creation_input_tokens);
      const output = toInt(usage.output_tokens);
      const thinking = toInt(usage.output_tokens_details?.thinking_tokens);

      const prev = seenCalls.get(key);
      if (prev) {
        // Keep the final streaming chunk (largest output_tokens).
        if (output > prev.output) {
          prev.inputUncached = inputUncached;
          prev.inputCached = inputCached;
          prev.cacheWrite = cacheWrite;
          prev.output = output;
          prev.thinking = thinking;
        } else if (output === prev.output) {
          if (thinking > prev.thinking) prev.thinking = thinking;
          if (inputUncached > prev.inputUncached) prev.inputUncached = inputUncached;
          if (inputCached > prev.inputCached) prev.inputCached = inputCached;
          if (cacheWrite > prev.cacheWrite) prev.cacheWrite = cacheWrite;
        }
        if (prev.tsMs === null && tsMs !== null) prev.tsMs = tsMs;
      } else {
        seenCalls.set(key, {
          sessionId: sid,
          tsMs,
          inputUncached,
          inputCached,
          cacheWrite,
          output,
          thinking,
        });
      }
    }
  }

  for (const call of seenCalls.values()) {
    if (call.tsMs === null) continue;
    const dayKey = formatDay(call.tsMs);
    if (!dayKey) continue;

    // Anthropic `output_tokens` already includes `thinking_tokens`.
    const total = call.inputUncached + call.inputCached + call.cacheWrite + call.output;
    acc.add(dayKey, {
      inputUncached: call.inputUncached,
      inputCached: call.inputCached,
      cacheWrite: call.cacheWrite,
      output: call.output,
      thinking: call.thinking,
      total,
      calls: 1,
      sessionId: call.sessionId,
    });
  }

  return acc.toProviderDays();
}
