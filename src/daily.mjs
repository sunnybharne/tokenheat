import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { addReadmeMarkers, formatCompactTokens, runCli } from './cli.mjs';
import { resolveMachineId } from './parsers/index.mjs';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAC_LABEL = 'com.tokenheat.daily';
const WINDOWS_TASK = 'tokenheat daily';
const MAX_LOG_LINES = 200;
const MAX_PUSH_TRIES = 5;

export const DAILY_HELP = [
  'Usage: tokenheat daily [options]',
  '',
  'Counts this computer’s use every day and sends it to your GitHub repo, where all your',
  'computers add up to one card. Run it once on each computer.',
  '',
  'Options:',
  '      --repo <owner/name>   GitHub repo for the card (default: the repo you are in)',
  '      --branch <name>       Branch to use; created if missing (default: the main branch)',
  '      --at <HH:MM>          Time of day (default: 21:00, or when the computer is next on)',
  '  -o, --out <dir>           Folder inside the repo (default: "tokenheat")',
  '  -y, --yes                 Do not ask before setting it up',
  '      --status              Show if it is on and how the last run went',
  '      --run                 Count and send now',
  '      --off                 Stop the daily run',
  '  -h, --help                Show help',
  '',
].join('\n');

/** Everything the daily run keeps on this computer lives in `~/.tokenheat`. */
function filesFor(home = os.homedir()) {
  const root = path.join(home, '.tokenheat');
  return {
    root,
    app: path.join(root, 'app'),
    bin: path.join(root, 'app', 'bin', 'tokenheat.js'),
    repo: path.join(root, 'repo'),
    settings: path.join(root, 'daily.json'),
    ledger: path.join(root, 'ai-usage.json'),
    log: path.join(root, 'daily.log'),
    lock: path.join(root, 'daily.lock'),
    plist: path.join(home, 'Library', 'LaunchAgents', `${MAC_LABEL}.plist`),
  };
}

function readSettings(files) {
  return existsSync(files.settings) ? JSON.parse(readFileSync(files.settings, 'utf8')) : null;
}

function writeLog(files, text) {
  const old = existsSync(files.log) ? readFileSync(files.log, 'utf8').trimEnd().split('\n') : [];
  const line = `${new Date().toISOString()} ${text.replace(/\s+/g, ' ').trim()}`;
  writeFileSync(files.log, `${[...old, line].slice(-MAX_LOG_LINES).join('\n')}\n`);
}

function readLog(files) {
  if (!existsSync(files.log)) return [];
  const entry = /^(\d{4}-\d\d-\d\dT\S+Z) (.*)$/gm;
  return [...readFileSync(files.log, 'utf8').matchAll(entry)].map(([, at, text]) => ({
    at: new Date(at),
    text,
  }));
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5 * 60_000,
    ...options,
  });
  if (result.error) {
    throw new Error(
      result.error.code === 'ENOENT'
        ? `${command} is not installed on this computer.`
        : `${command}: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || `${command} failed`).trim());
  }
  return result.stdout.trim();
}

// A scheduled run has nobody to answer a login window, so git must fail instead of asking.
function git(cwd, args) {
  try {
    return run('git', args, {
      cwd,
      env: {
        ...process.env,
        LC_ALL: 'C',
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -oBatchMode=yes',
      },
    });
  } catch (error) {
    const noAccess =
      /could not read (?:Username|Password)|Authentication failed|prompts disabled|Permission (?:to|denied)|publickey|\b403\b|Repository not found/i;
    if (!noAccess.test(error.message)) throw error;
    throw new Error(
      'GitHub did not let this computer in. Sign in, for example with "gh auth login", check the repo name, then try again.',
    );
  }
}

/**
 * Turns `owner/name`, a git URL or a local repo folder into a git URL.
 * @param {string | undefined} value
 * @param {string} [cwd]
 * @returns {string}
 */
export function resolveRepoUrl(value, cwd = process.cwd()) {
  if (value && /^[\w.-]+\/[\w.-]+$/.test(value) && !value.startsWith('.')) {
    return `https://github.com/${value.replace(/\.git$/, '')}.git`;
  }
  let url = value;
  if (!value || !/^(?:https?|ssh|file):\/\/|^[\w.-]+@[\w.-]+:/.test(value)) {
    try {
      url = git(path.resolve(cwd, value || '.'), ['remote', 'get-url', 'origin']);
    } catch {
      throw new Error('Say which GitHub repo to use, for example: --repo you/you');
    }
  }
  // Never copy a login that someone saved inside the URL.
  return url.replace(/^(https?:\/\/)[^/@]+@/, '$1');
}

function mainBranchOf(url) {
  const answer = git(os.tmpdir(), ['ls-remote', '--symref', url, 'HEAD']);
  return /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(answer)?.[1] ?? 'main';
}

function cardUrl({ url, branch, mainBranch }) {
  const page = url.replace(/^git@github\.com:/, 'https://github.com/').replace(/\.git$/, '');
  return branch === mainBranch ? page : `${page}/tree/${branch}`;
}

/**
 * Makes the private clone match GitHub exactly. Nothing but this tool writes to it.
 * @returns {string | null} The commit GitHub has now, or null when the branch is new.
 */
function matchGitHub(repoDir, { url, branch }) {
  const ref = `refs/heads/${branch}`;
  const start = () => {
    rmSync(repoDir, { recursive: true, force: true });
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init', '--quiet']);
    git(repoDir, ['symbolic-ref', 'HEAD', ref]);
    git(repoDir, ['remote', 'add', 'origin', url]);
    git(repoDir, ['config', 'core.autocrlf', 'false']);
  };
  if (!existsSync(path.join(repoDir, '.git'))) start();
  git(repoDir, ['remote', 'set-url', 'origin', url]);

  if (!git(repoDir, ['ls-remote', '--heads', 'origin', ref])) {
    start();
    return null;
  }
  git(repoDir, ['fetch', '--quiet', '--depth', '1', 'origin', ref]);
  git(repoDir, ['checkout', '--quiet', '--force', '-B', branch, 'FETCH_HEAD']);
  git(repoDir, ['clean', '-fdq']);
  return git(repoDir, ['rev-parse', 'HEAD']);
}

async function tokenheat(args) {
  let output = '';
  const stream = { write: (text) => (output += text) };
  if ((await runCli(args, { stdout: stream, stderr: stream })) !== 0) throw new Error(output);
  return output;
}

function sameNumbers(a, b) {
  const plain = (text) => JSON.stringify({ ...JSON.parse(text), updatedAt: '', timezone: '' });
  return plain(a) === plain(b);
}

/**
 * One daily run: count, put this computer's file in the repo, redraw the card, push.
 * If another computer pushed first, start again from what GitHub has and add ours to it.
 * @returns {Promise<string>} What happened, in one line.
 */
export async function countAndSend(files, { beforePush } = {}) {
  const settings = readSettings(files);
  if (!settings) throw new Error('Daily is not set up here yet. Run: tokenheat daily --repo you/you');
  if (settings.codexHome) process.env.CODEX_HOME ??= settings.codexHome;

  const outDir = path.join(files.repo, settings.out);
  const machinesDir = path.join(outDir, 'machines');
  const shardPath = path.join(machinesDir, `${settings.machineId}.json`);

  let onGitHub = matchGitHub(files.repo, settings);
  const before = existsSync(shardPath) ? readFileSync(shardPath, 'utf8') : null;
  await tokenheat([
    ...['scan', '--out', outDir, '--ledger', files.ledger, '--no-svg'],
    ...['--machine-id', settings.machineId],
  ]);
  const shard = readFileSync(shardPath, 'utf8');
  if (before && sameNumbers(before, shard)) return 'nothing new since the last run';

  for (let attempt = 1; ; attempt += 1) {
    mkdirSync(machinesDir, { recursive: true });
    writeFileSync(shardPath, shard);
    // Repos made with `tokenheat init` have a GitHub Action that draws the card.
    if (!existsSync(path.join(files.repo, '.github', 'workflows', 'tokenheat.yml'))) {
      const readme = path.join(files.repo, 'README.md');
      addReadmeMarkers(readme, settings.out);
      await tokenheat(['render', '--input', machinesDir, '--out', outDir, '--readme', readme]);
    }
    git(files.repo, ['add', '--all']);
    if (!git(files.repo, ['status', '--porcelain'])) break; // An earlier push did get through.
    git(files.repo, [
      ...['-c', 'user.name=tokenheat', '-c', 'user.email=tokenheat@localhost'],
      ...['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-verify'],
      ...['--message', 'chore(tokenheat): daily update'],
    ]);
    try {
      beforePush?.(attempt);
      git(files.repo, ['push', '--quiet', 'origin', `HEAD:refs/heads/${settings.branch}`]);
      break;
    } catch (error) {
      const now = matchGitHub(files.repo, settings);
      if (now === onGitHub || attempt === MAX_PUSH_TRIES) throw error;
      onGitHub = now;
    }
  }

  const days = Object.values(JSON.parse(shard).days);
  const total = days.flatMap(Object.values).reduce((sum, tool) => sum + tool.total, 0);
  return `sent ${formatCompactTokens(total)} tokens on ${days.length} days`;
}

function takeLock(files) {
  mkdirSync(files.root, { recursive: true });
  try {
    writeFileSync(files.lock, String(process.pid), { flag: 'wx' });
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  try {
    const pid = Number(readFileSync(files.lock, 'utf8'));
    if (pid > 0 && process.kill(pid, 0)) return false;
  } catch {
    // Left behind by a run that was cut off.
  }
  writeFileSync(files.lock, String(process.pid));
  return true;
}

async function runNow(files, io) {
  if (!takeLock(files)) {
    io.stdout.write('Another run is still busy.\n');
    return 0;
  }
  try {
    writeLog(files, 'started');
    const result = await countAndSend(files);
    writeLog(files, `ok: ${result}`);
    io.stdout.write(`${result}\n`);
    return 0;
  } catch (error) {
    writeLog(files, `failed: ${error.message}`);
    io.stdout.write(`failed: ${error.message}\n`);
    return 1;
  } finally {
    rmSync(files.lock, { force: true });
  }
}

function escapeXml(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** The macOS job. It starts at login and at the set time, or on wake if the Mac was asleep. */
export function buildLaunchAgent({ node, bin, log, at, pathEnv }) {
  const [hour, minute] = at.split(':').map(Number);
  // The saved Node can disappear after an upgrade, so fall back to the one the user's shell finds.
  const script =
    'N="$1"; [ -x "$N" ] || N=$(/bin/zsh -lic "command -v node" 2>/dev/null | tail -n 1); exec "$N" "$2" daily --run';
  const text = (value) => `<string>${escapeXml(value)}</string>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>${text(MAC_LABEL)}`,
    `  <key>ProgramArguments</key><array>${['/bin/sh', '-c', script, 'tokenheat', node, bin].map(text).join('')}</array>`,
    `  <key>EnvironmentVariables</key><dict><key>PATH</key>${text(pathEnv)}</dict>`,
    '  <key>RunAtLoad</key><true/>',
    `  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer></dict>`,
    '  <key>ProcessType</key><string>Background</string>',
    `  <key>StandardErrorPath</key>${text(log)}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/** The Windows job. It runs at the set time, or soon after the PC is next on. */
export function buildWindowsTaskScript({ node, bin, at }) {
  const quote = (text) => `'${text.replaceAll("'", "''")}'`;
  const command = `if exist "${node}" ("${node}" "${bin}" daily --run) else (node "${bin}" daily --run)`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ${quote(`--headless cmd.exe /d /s /c "${command}"`)}`,
    `$trigger = New-ScheduledTaskTrigger -Daily -At ${quote(at)}`,
    '$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1)',
    `Register-ScheduledTask -TaskName ${quote(WINDOWS_TASK)} -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${quote(WINDOWS_TASK)}`,
  ].join('\n');
}

function powershell(script) {
  const encoded = Buffer.from(`$ProgressPreference = 'SilentlyContinue'\n${script}`, 'utf16le');
  return run('powershell.exe', [
    ...['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text'],
    ...['-EncodedCommand', encoded.toString('base64')],
  ]);
}

function macJob() {
  return `gui/${process.getuid()}/${MAC_LABEL}`;
}

/** Turns the daily job on and starts it once, so setup proves that the real job works. */
async function turnOn(files, at) {
  if (process.platform === 'win32') {
    powershell(buildWindowsTaskScript({ node: process.execPath, bin: files.bin, at }));
    return;
  }
  const pathEnv = (process.env.PATH || '')
    .split(':')
    .filter((dir) => dir && !dir.includes('node_modules'))
    .join(':');
  mkdirSync(path.dirname(files.plist), { recursive: true });
  writeFileSync(
    files.plist,
    buildLaunchAgent({ node: process.execPath, bin: files.bin, log: files.log, at, pathEnv }),
  );
  try {
    run('launchctl', ['bootout', macJob()]);
  } catch {
    // It was not on yet.
  }
  for (let tries = 1; ; tries += 1) {
    try {
      run('launchctl', ['bootstrap', `gui/${process.getuid()}`, files.plist]);
      return;
    } catch (error) {
      if (tries === 10) throw error; // The old job can take a moment to go away.
      await sleep(500);
    }
  }
}

function turnOff(files) {
  if (process.platform === 'win32') {
    powershell(
      `Get-ScheduledTask -TaskName '${WINDOWS_TASK}' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false`,
    );
    return;
  }
  try {
    run('launchctl', ['bootout', macJob()]);
  } catch {
    // It was not on.
  }
  rmSync(files.plist, { force: true });
}

function isOn() {
  try {
    if (process.platform === 'darwin') run('launchctl', ['print', macJob()]);
    else if (process.platform === 'win32') powershell(`Get-ScheduledTask -TaskName '${WINDOWS_TASK}'`);
    else return run('crontab', ['-l']).includes('daily --run');
    return true;
  } catch {
    return false;
  }
}

async function waitForFirstRun(files, since) {
  for (;;) {
    const entries = readLog(files).filter((entry) => entry.at >= since);
    const end = entries.find((entry) => entry.text !== 'started');
    if (end) return end.text;
    const waited = Date.now() - since;
    if (entries.length === 0 && waited > 60_000) {
      return 'failed: the daily job did not start. Sign in to this computer’s desktop, then try again.';
    }
    if (waited > 30 * 60_000) return 'failed: the first run took more than 30 minutes.';
    await sleep(500);
  }
}

async function setUp(files, values, io) {
  const saved = readSettings(files);
  const url = !values.repo && saved ? saved.url : resolveRepoUrl(values.repo);
  const mainBranch = mainBranchOf(url);
  const sameRepo = saved?.url === url;
  const settings = {
    url,
    branch: values.branch || (sameRepo ? saved.branch : mainBranch),
    mainBranch,
    out: (values.out || (sameRepo ? saved.out : 'tokenheat')).replace(/^\.\/+|\/+$/g, ''),
    at: values.at || saved?.at || '21:00',
    machineId: saved?.machineId ?? resolveMachineId(),
    ...(process.env.CODEX_HOME ? { codexHome: path.resolve(process.env.CODEX_HOME) } : {}),
  };
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(settings.at)) {
    throw new Error(`Invalid --at "${settings.at}": use a time like 21:00`);
  }
  if (path.isAbsolute(settings.out) || settings.out.split(/[\\/]/).includes('..')) {
    throw new Error(`Invalid --out "${settings.out}": use a folder inside the repo`);
  }

  io.stdout.write(
    [
      `Every day at ${settings.at}, this computer will count its AI use and update your card at`,
      `  ${cardUrl(settings)}`,
      'It sends dates, tool names and token counts. Never chats, file names or project names.',
      '',
    ].join('\n'),
  );
  if (!values.yes) {
    if (!process.stdin.isTTY) throw new Error('Add --yes to set it up without a question.');
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question('Set it up? [Y/n] ');
    prompt.close();
    if (/^n/i.test(answer.trim())) return 0;
  }

  // Keep a copy, so the daily run never downloads and runs new code by itself.
  mkdirSync(files.root, { recursive: true });
  if (path.resolve(files.app) !== PACKAGE_ROOT) {
    rmSync(files.app, { recursive: true, force: true });
    for (const part of ['bin', 'src', 'package.json']) {
      cpSync(path.join(PACKAGE_ROOT, part), path.join(files.app, part), { recursive: true });
    }
  }
  writeFileSync(files.settings, `${JSON.stringify(settings, null, 2)}\n`);

  io.stdout.write('Counting. The first time can take a few minutes.\n');
  const since = new Date();
  const hasScheduler = process.platform === 'darwin' || process.platform === 'win32';
  if (hasScheduler) await turnOn(files, settings.at);
  else await runNow(files, { stdout: { write: () => {} } });
  const result = await waitForFirstRun(files, since);

  if (result.startsWith('failed: ')) {
    if (hasScheduler) turnOff(files);
    throw new Error(`Not set up. ${result.slice('failed: '.length)}`);
  }
  io.stdout.write(`Done: ${result.slice('ok: '.length)}.\n`);
  if (!hasScheduler) {
    const [hour, minute] = settings.at.split(':').map(Number);
    const command = `"${process.execPath}" "${files.bin}" daily --run`;
    io.stdout.write(
      `To repeat it daily, run "crontab -e" and add:\n${minute} ${hour} * * * ${command}\n@reboot ${command}\n`,
    );
  }
  return 0;
}

export async function handleDaily(args, io) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      repo: { type: 'string' },
      branch: { type: 'string' },
      out: { type: 'string', short: 'o' },
      at: { type: 'string' },
      yes: { type: 'boolean', short: 'y', default: false },
      run: { type: 'boolean', default: false },
      status: { type: 'boolean', default: false },
      off: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const files = filesFor();

  if (values.help) {
    io.stdout.write(DAILY_HELP);
    return 0;
  }
  if (values.run) return runNow(files, io);
  if (values.off) {
    turnOff(files);
    io.stdout.write('The daily run is off. Numbers already on GitHub stay there.\n');
    return 0;
  }
  if (values.status) {
    const settings = readSettings(files);
    const last = readLog(files).at(-1);
    io.stdout.write(
      [
        settings && isOn() ? `Daily run: on, at ${settings.at}` : 'Daily run: off',
        ...(settings ? [`Card:      ${cardUrl(settings)}`] : []),
        ...(last ? [`Last run:  ${last.at.toLocaleString()}, ${last.text}`] : []),
        '',
      ].join('\n'),
    );
    return 0;
  }
  return setUp(files, values, io);
}
