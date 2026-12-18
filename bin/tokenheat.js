#!/usr/bin/env node

import { runCli } from '../src/cli.mjs';

try {
  const exitCode = await runCli(process.argv.slice(2));
  if (typeof exitCode === 'number' && exitCode !== 0) {
    process.exitCode = exitCode;
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`tokenheat: ${message}\n`);
  process.exitCode = 1;
}
