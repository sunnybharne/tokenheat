import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';

import { buildLaunchAgent, buildWindowsTaskScript, countAndSend, resolveRepoUrl } from '../src/daily.mjs';

const BIN = path.resolve(import.meta.dirname, '..', 'bin', 'tokenheat.js');
const root = mkdtempSync(path.join(os.tmpdir(), 'tokenheat-daily-'));
const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

before(() => delete process.env.CODEX_HOME);
after(() => {
  Object.assign(process.env, realHome);
  rmSync(root, { recursive: true, force: true });
});

function makeGitHub(name) {
  const dir = path.join(root, `${name}.git`);
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', dir);
  return { url: pathToFileURL(dir).href, read: (file) => git(dir, 'show', `card:${file}`), dir };
}

/** A pretend computer with its own home folder, one Codex call per given day, and saved settings. */
function makeComputer(name, machineId, url) {
  const home = path.join(root, name);
  const files = {
    root: path.join(home, '.tokenheat'),
    repo: path.join(home, '.tokenheat', 'repo'),
    settings: path.join(home, '.tokenheat', 'daily.json'),
    ledger: path.join(home, '.tokenheat', 'ai-usage.json'),
  };
  mkdirSync(files.root, { recursive: true });
  writeFileSync(files.settings, JSON.stringify({ url, branch: 'card', out: 'tokenheat', machineId }));
  return {
    use(day, tokens) {
      const dir = path.join(home, '.codex', 'sessions', day.replaceAll('-', '/'));
      mkdirSync(dir, { recursive: true });
      const usage = { input_tokens: tokens, output_tokens: 0, total_tokens: tokens };
      const line = {
        timestamp: `${day}T12:00:00.000Z`,
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } },
      };
      writeFileSync(path.join(dir, `rollout-${name}-${day}.jsonl`), `${JSON.stringify(line)}\n`);
    },
    send(options) {
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      return countAndSend(files, options);
    },
    sendNow() {
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      execFileSync(process.execPath, [BIN, 'daily', '--run'], { env });
    },
  };
}

const totalOn = (github) => JSON.parse(github.read('tokenheat/ai-usage.json')).totals.totalTokens;

test('resolveRepoUrl understands names, links and folders, and drops saved logins', () => {
  assert.equal(resolveRepoUrl('you/you'), 'https://github.com/you/you.git');
  assert.equal(resolveRepoUrl('git@github.com:you/you.git'), 'git@github.com:you/you.git');
  assert.equal(resolveRepoUrl('https://me:secret@github.com/you/you'), 'https://github.com/you/you');

  const folder = path.join(root, 'clone');
  git(root, 'init', '--quiet', folder);
  assert.throws(() => resolveRepoUrl(undefined, folder), /--repo you\/you/);
  git(folder, 'remote', 'add', 'origin', 'https://me:secret@github.com/you/you.git');
  assert.equal(resolveRepoUrl(undefined, folder), 'https://github.com/you/you.git');
});

test('the first run makes the branch and the card, and a run without new use sends nothing', async () => {
  const github = makeGitHub('first');
  const mac = makeComputer('first-mac', 'm_aaaaaaaaaa', github.url);
  mac.use('2026-12-16', 1000);
  assert.equal(await mac.send(), 'sent 1.0K tokens on 1 days');
  assert.match(github.read('README.md'), /tokenheat\/ai-usage-dark\.svg/);
  assert.match(github.read('tokenheat/ai-usage-light.svg'), /^<svg /);
  assert.equal(git(github.dir, 'log', '-1', '--format=%an <%ae>', 'card'), 'tokenheat <tokenheat@localhost>');

  assert.equal(await mac.send(), 'nothing new since the last run');
  assert.equal(git(github.dir, 'rev-list', '--count', 'card'), '1');
});

test('computers add up, even when another one sends at the same moment', async () => {
  const github = makeGitHub('two');
  const mac = makeComputer('two-mac', 'm_aaaaaaaaaa', github.url);
  const pc = makeComputer('two-pc', 'm_bbbbbbbbbb', github.url);
  mac.use('2026-12-16', 1000);
  pc.use('2026-12-16', 500);
  await mac.send();
  await pc.send();
  assert.equal(totalOn(github), 1500);

  mac.use('2026-12-17', 30);
  pc.use('2026-12-17', 4);
  // The PC's push lands just before the Mac's, so GitHub turns the Mac's first try down.
  let tries = 0;
  await mac.send({ beforePush: (attempt) => { tries = attempt; if (attempt === 1) pc.sendNow(); } });
  assert.equal(tries, 2);
  assert.equal(totalOn(github), 1534);
});

test('numbers stay after the logs are deleted', async () => {
  const github = makeGitHub('deleted');
  const mac = makeComputer('deleted-mac', 'm_aaaaaaaaaa', github.url);
  mac.use('2026-12-16', 1000);
  await mac.send();
  rmSync(path.join(root, 'deleted-mac', '.codex'), { recursive: true });
  mac.use('2026-12-17', 1);
  await mac.send();
  assert.equal(totalOn(github), 1001);
});

test('leaves the drawing to the GitHub Action when the repo has one', async () => {
  const github = makeGitHub('action');
  const clone = path.join(root, 'action-clone');
  git(root, 'clone', '--quiet', github.dir, clone);
  mkdirSync(path.join(clone, '.github', 'workflows'), { recursive: true });
  writeFileSync(path.join(clone, '.github', 'workflows', 'tokenheat.yml'), 'name: x\n');
  git(clone, 'add', '--all');
  git(clone, '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '--quiet', '-m', 'init');
  git(clone, 'push', '--quiet', 'origin', 'HEAD:card');

  const mac = makeComputer('action-mac', 'm_aaaaaaaaaa', github.url);
  mac.use('2026-12-16', 1000);
  await mac.send();
  assert.equal(
    git(github.dir, 'show', '--name-only', '--format=', 'card'),
    'tokenheat/machines/m_aaaaaaaaaa.json',
  );
});

test('the scheduled jobs start the installed copy at the chosen time', () => {
  const plist = buildLaunchAgent({
    node: '/opt/a & b/node',
    bin: '/Users/you/.tokenheat/app/bin/tokenheat.js',
    log: '/Users/you/.tokenheat/daily.log',
    at: '08:05',
    pathEnv: '/usr/bin:/bin',
  });
  assert.match(plist, /<key>Hour<\/key><integer>8<\/integer><key>Minute<\/key><integer>5<\/integer>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<string>\/opt\/a &amp; b\/node<\/string>/);
  if (process.platform === 'darwin') execFileSync('plutil', ['-lint', '-'], { input: plist });

  const task = buildWindowsTaskScript({
    node: "C:\\Users\\O'Neil\\node.exe",
    bin: 'C:\\x\\tokenheat.js',
    at: '21:00',
  });
  assert.match(task, /-Daily -At '21:00'/);
  assert.match(task, /-StartWhenAvailable/);
  assert.match(task, /O''Neil/);
});
