#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  describeConnection,
  formatInconclusive,
  formatTopCandidates,
  normalizeModel,
  runFingerprint,
} from '../lib/core.mjs';
import { resolveConnection } from '../lib/provider.mjs';
import { readSettings, stateDir } from '../lib/state.mjs';

function arg(name, fallback = '') {
  const index = process.argv.indexOf(name);
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1];
  return fallback;
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log([
    'Codex Fingerprint Guard · 手动检测',
    '',
    '  node scripts/check.mjs [--model gpt-6.3-astra] [--effort low] [--provider auto|chatgpt|custom] [--json]',
    '',
    '说明：按 Codex 当前配置解析上游（默认跟随 Codex 的 ChatGPT 登录/自定义提供方），',
    '     发送 3 个 Dubias 开放式指纹样本（并发 3 个，每个约 20–120 秒）。',
    '     检测过程会真实消耗请求额度。',
    '     退出码：0 = 指纹通过；2 = 指纹异常；1 = 未定/出错。',
    '     本脚本只运行一次，不读写某个会话的 hook 状态。',
    '',
    '覆盖项：settings.json 或环境变量 CODEX_FP_PROVIDER / BASE_URL / API_KEY / AUTH_FILE / PROXY。',
    '',
  ].join('\n'));
  process.exit(0);
}

const asJson = process.argv.includes('--json');
const settings = readSettings();
const cliProvider = arg('--provider', '');
if (cliProvider) settings.provider = cliProvider;
const connection = resolveConnection({ settings, env: process.env });
const model = normalizeModel(arg('--model', settings.models[0] || 'gpt-6.3-astra'));
const effortArg = arg('--effort', settings.effort || 'low');
const effort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(effortArg) ? effortArg : 'low';

if (!asJson) {
  console.log(`🧬 Codex 模型指纹检测：${model}（effort=${effort}）`);
  console.log(`   上游：${describeConnection(connection)}`);
  for (const warning of connection.warnings || []) console.log(`   ⚠ ${warning}`);
  if (!connection.ok) console.log(`   ⚠ ${connection.error}`);
  console.log('   正在发送 3 个指纹样本，最长可能需要约 4 分钟，请稍候…');
}

const now = Date.now();
const check = await runFingerprint({
  connection,
  proxySetting: settings.proxy,
  env: process.env,
  model,
  effort,
  count: settings.count,
  parallel: settings.parallel,
  timeoutSeconds: settings.timeoutSeconds,
  sessionId: `manual-${now}`,
  now,
});
check.manual = true;

try {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(path.join(stateDir(), 'last-manual-check.json'), JSON.stringify(check, null, 2), 'utf8');
} catch {}

if (asJson) {
  console.log(JSON.stringify(check, null, 2));
} else {
  const top = formatTopCandidates(check, 5);
  console.log('');
  if (check.status === 'healthy') {
    console.log(`✅ 指纹通过：${check.expectedModel}${check.probability != null ? `（Top-1 概率 ${(check.probability * 100).toFixed(1)}%）` : ''}，有效样本 ${check.validSamples}/${check.totalSamples}，用时 ${(check.durationMs / 1000).toFixed(1)}s。`);
  } else if (check.status === 'mismatch') {
    console.log(`⛔ 指纹异常：期望 ${check.expectedModel}，最像 ${check.prediction || '未知'}（${check.probability != null ? (check.probability * 100).toFixed(1) + '%' : '无概率'}），有效样本 ${check.validSamples}/${check.totalSamples}，用时 ${(check.durationMs / 1000).toFixed(1)}s。`);
  } else {
    console.log(formatInconclusive(check));
  }
  if (top) console.log(`\n候选排名：\n${top}`);
  if (check.error) console.log(`\n错误：${check.error}`);
  console.log(`\n结果已保存：${path.join(stateDir(), 'last-manual-check.json')}`);
  console.log('提醒：Dubias 是封闭集统计指纹，仅作参考，不是官方身份证明。');
}

process.exit(check.status === 'healthy' ? 0 : check.status === 'mismatch' ? 2 : 1);
