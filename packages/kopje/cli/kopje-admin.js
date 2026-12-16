#!/usr/bin/env node
/* global process */
import { run } from "./lib/main.js";

process.exitCode = await run({
  argv: process.argv.slice(2),
  env: process.env,
  stdout: process.stdout,
  stderr: process.stderr,
});
