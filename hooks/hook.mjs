#!/usr/bin/env node
import fs from 'node:fs';
import { handleHookInput } from '../lib/hook-runner.mjs';

let raw = '';
try {
  raw = fs.readFileSync(0, 'utf8');
} catch {
  raw = '';
}

let input = {};
if (raw.trim()) {
  try {
    input = JSON.parse(raw);
  } catch {
    // An unreadable hook payload must not break the prompt: fail open.
    process.exit(0);
  }
}

try {
  const output = await handleHookInput(input);
  if (output && Object.keys(output).length > 0) {
    process.stdout.write(`${JSON.stringify(output)}\n`);
  }
  process.exit(0);
} catch (err) {
  // A hook crash should never block a prompt. Print a non-blocking notice.
  const message = String(err?.message || err).slice(0, 300);
  process.stdout.write(`${JSON.stringify({
    systemMessage: `🧬 模型指纹 hook 自身出错，已放行（不拦截）：${message}`,
  })}\n`);
  process.exit(0);
}
