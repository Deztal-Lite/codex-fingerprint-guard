import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  classifyDetection,
  getDetector,
  isContinueWord,
  runFingerprint,
} from '../lib/core.mjs';
import { handleUserPromptSubmit } from '../lib/hook-runner.mjs';
import { readState, settingsPath } from '../lib/state.mjs';

const EXPECTED = 'gpt-6.3-astra';
const OTHER = 'gpt-5.6-luna';
const TEST_CONNECTION = {
  ok: true,
  kind: 'custom',
  provider: 'test',
  label: 'unit-test provider',
  baseUrl: 'http://unit.invalid/v1',
  apiKey: 'sk-unit-test-secret',
  auth: null,
  headers: {},
  source: 'test',
  warnings: [],
};

function analysis(overrides = {}) {
  const prediction = overrides.prediction ?? EXPECTED;
  const probability = overrides.probability ?? 0.99;
  const results = overrides.results ?? [
    { model: prediction, display_name: prediction, probability, score: 100 },
    { model: EXPECTED === prediction ? OTHER : EXPECTED, display_name: 'other', probability: +(1 - probability).toFixed(3), score: 10 },
  ];
  return {
    decision: overrides.decision ?? 'scored',
    prediction,
    prediction_name: prediction,
    results,
    probability: overrides.decision === 'partial' ? null : probability,
    used_outputs: overrides.used_outputs ?? 3,
    evidence: { reason: 'unit-test' },
  };
}

function detection(overrides = {}) {
  const decision = overrides.decision ?? 'scored';
  const samples = overrides.samples ?? [
    { state: 'complete', count: 300, expected_count: 300, first_byte_ms: 10, error: null },
    { state: 'complete', count: 300, expected_count: 300, first_byte_ms: 10, error: null },
    { state: 'complete', count: 300, expected_count: 300, first_byte_ms: 10, error: null },
  ];
  return {
    challenges: [],
    samples,
    analysis: overrides.analysis === undefined ? analysis(overrides) : overrides.analysis,
    error: overrides.error ?? null,
  };
}

function fakeDetector(result) {
  return {
    builtAt: '2026-12-18T17:45:14.810Z',
    calls: 0,
    async detect() {
      this.calls += 1;
      return result;
    },
  };
}

function tempEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-relay-fp-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_FP_STATE_DIR: dir };
  for (const name of [
    'CODEX_FP_DISABLE', 'CODEX_FP_MODE', 'CODEX_FP_TTL_MINUTES', 'CODEX_FP_RETRY_SECONDS',
    'CODEX_FP_TIMEOUT_SECONDS', 'CODEX_FP_EFFORT', 'CODEX_FP_COUNT', 'CODEX_FP_PARALLEL',
    'CODEX_FP_MODELS', 'CODEX_FP_PROVIDER', 'CODEX_FP_BASE_URL', 'CODEX_FP_API_KEY',
    'CODEX_FP_API_KEY_ENV', 'CODEX_FP_AUTH_FILE', 'CODEX_FP_PROXY',
  ]) delete env[name];
  return { dir, env };
}

function prompt(promptText, overrides = {}) {
  return {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'test-session',
    prompt: promptText,
    model: EXPECTED,
    ...overrides,
  };
}

test('bundled Dubias reference bank loads offline', async () => {
  const d = await getDetector();
  assert.equal(d.builtAt, '2026-12-18T17:45:14.810Z');
  assert.equal(typeof d.detect, 'function');
});

test('classifyDetection: healthy top-1 expected', () => {
  const c = classifyDetection(detection(), EXPECTED);
  assert.equal(c.status, 'healthy');
  assert.equal(c.prediction, EXPECTED);
  assert.equal(c.validSamples, 3);
  assert.equal(c.totalSamples, 3);
  assert.equal(c.probability, 0.99);
});

test('classifyDetection: confident other model is mismatch', () => {
  const c = classifyDetection(detection({ prediction: OTHER, probability: 0.97 }), EXPECTED);
  assert.equal(c.status, 'mismatch');
  assert.equal(c.prediction, OTHER);
  assert.equal(c.topCandidates[0].model, OTHER);
});

test('classifyDetection: ambiguous scored result is not a block', () => {
  const amb = {
    decision: 'scored',
    prediction: OTHER,
    prediction_name: OTHER,
    probability: 0.52,
    used_outputs: 3,
    results: [
      { model: OTHER, display_name: OTHER, probability: 0.52, score: 80 },
      { model: EXPECTED, display_name: EXPECTED, probability: 0.48, score: 70 },
    ],
  };
  const c = classifyDetection(detection({ analysis: amb }), EXPECTED);
  assert.equal(c.status, 'inconclusive');
});

test('classifyDetection: partial with expected top is hint only', () => {
  const partial = analysis({ decision: 'partial', prediction: EXPECTED, probability: 0.8 });
  const c = classifyDetection(detection({ decision: 'partial', analysis: partial }), EXPECTED);
  assert.equal(c.status, 'inconclusive');
  assert.equal(c.hintExpected, true);
});

test('classifyDetection: missing analysis becomes error', () => {
  const c = classifyDetection({ samples: [], analysis: null, error: 'boom' }, EXPECTED);
  assert.equal(c.status, 'error');
  assert.equal(c.error, 'boom');
});

test('isContinueWord only accepts a bare override word', () => {
  assert.equal(isContinueWord('继续', {}), true);
  assert.equal(isContinueWord(' 继续！ ', {}), true);
  assert.equal(isContinueWord('继续吧', {}), true);
  assert.equal(isContinueWord('继续帮我改代码', {}), false);
  assert.equal(isContinueWord('/continue', {}), true);
});

test('hook healthy: checks every prompt by default', async (t) => {
  const { env } = tempEnv(t);
  const d = fakeDetector(detection());
  const first = await handleUserPromptSubmit(prompt('你好'), { env, detector: d, now: 100000, connection: TEST_CONNECTION });
  assert.match(first.systemMessage, /指纹通过/);
  assert.equal(first.decision, undefined);
  assert.equal(d.calls, 1);
  assert.equal(readState('test-session', env).lastCheck.status, 'healthy');

  const second = await handleUserPromptSubmit(prompt('再问一句'), { env, detector: d, now: 110000, connection: TEST_CONNECTION });
  assert.match(second.systemMessage, /指纹通过/);
  assert.equal(d.calls, 2, 'each prompt is checked when no TTL is configured');
});

test('hook optional TTL cache: healthy results can be reused when configured', async (t) => {
  const { env } = tempEnv(t);
  fs.writeFileSync(settingsPath(env), JSON.stringify({ ttlMinutes: 60, retrySeconds: 300 }));
  const d = fakeDetector(detection());
  const first = await handleUserPromptSubmit(prompt('你好'), { env, detector: d, now: 100000, connection: TEST_CONNECTION });
  assert.match(first.systemMessage, /指纹通过/);
  assert.equal(d.calls, 1);

  const second = await handleUserPromptSubmit(prompt('再问一句'), { env, detector: d, now: 110000, connection: TEST_CONNECTION });
  assert.deepEqual(second, {});
  assert.equal(d.calls, 1);

  const afterTtl = await handleUserPromptSubmit(prompt('过了一小时'), {
    env, detector: d, now: 100000 + 60 * 60_000 + 1, connection: TEST_CONNECTION,
  });
  assert.match(afterTtl.systemMessage, /指纹通过/);
  assert.equal(d.calls, 2);
});

test('hook mismatch: blocks every prompt by default and 继续 unlocks only that prompt', async (t) => {
  const { env } = tempEnv(t);
  const d = fakeDetector(detection({ prediction: OTHER, probability: 0.98 }));
  const first = await handleUserPromptSubmit(prompt('改一下文件'), { env, detector: d, now: 200000, connection: TEST_CONNECTION });
  assert.equal(first.decision, 'block');
  assert.match(first.reason, /指纹异常/);
  assert.match(first.reason, /继续/);
  assert.equal(first.systemMessage, first.reason, 'blocked prompts also carry a visible systemMessage');
  assert.equal(d.calls, 1);

  const second = await handleUserPromptSubmit(prompt('换个问题'), { env, detector: d, now: 210000, connection: TEST_CONNECTION });
  assert.equal(second.decision, 'block');
  assert.equal(d.calls, 2, 'mismatch is rechecked on every prompt by default');

  const override = await handleUserPromptSubmit(prompt('继续'), { env, detector: d, now: 220000, connection: TEST_CONNECTION });
  assert.match(override.systemMessage, /放行/);
  assert.match(override.systemMessage, /下一条消息会重新检测/);
  assert.equal(override.decision, undefined);
  assert.ok(readState('test-session', env).approvedAtMs);
  assert.equal(d.calls, 2);

  const afterOverride = await handleUserPromptSubmit(prompt('继续干活'), { env, detector: d, now: 230000, connection: TEST_CONNECTION });
  assert.equal(afterOverride.decision, 'block');
  assert.equal(d.calls, 3, 'the next prompt is checked again after an override');
  assert.equal(readState('test-session', env).approvedAtMs, null);
});

test('hook optional TTL cache: cached mismatch is reused within TTL and 继续 unlocks only the next prompt', async (t) => {
  const { env } = tempEnv(t);
  fs.writeFileSync(settingsPath(env), JSON.stringify({ ttlMinutes: 60, retrySeconds: 300 }));
  const d = fakeDetector(detection({ prediction: OTHER, probability: 0.98 }));
  const first = await handleUserPromptSubmit(prompt('改一下文件'), { env, detector: d, now: 200000, connection: TEST_CONNECTION });
  assert.equal(first.decision, 'block');
  assert.equal(d.calls, 1);

  const second = await handleUserPromptSubmit(prompt('换个问题'), { env, detector: d, now: 210000, connection: TEST_CONNECTION });
  assert.equal(second.decision, 'block');
  assert.equal(d.calls, 1, 'TTL cache reuses the mismatch when explicitly configured');

  const override = await handleUserPromptSubmit(prompt('继续'), { env, detector: d, now: 220000, connection: TEST_CONNECTION });
  assert.match(override.systemMessage, /放行/);
  assert.equal(d.calls, 1);

  const afterOverride = await handleUserPromptSubmit(prompt('继续干活'), { env, detector: d, now: 230000, connection: TEST_CONNECTION });
  assert.equal(afterOverride.decision, 'block');
  assert.equal(d.calls, 2, 'the next prompt is checked even when TTL caching is enabled');
});

test('hook mode=warn: mismatch warns but does not block', async (t) => {
  const { env, dir } = tempEnv(t);
  fs.writeFileSync(settingsPath(env), JSON.stringify({ mode: 'warn' }));
  const d = fakeDetector(detection({ prediction: OTHER, probability: 0.98 }));
  const result = await handleUserPromptSubmit(prompt('继续'), { env, detector: d, now: 300000, connection: TEST_CONNECTION });
  assert.equal(result.decision, undefined);
  assert.match(result.systemMessage, /仅警告/);
  assert.equal(d.calls, 1);
  const again = await handleUserPromptSubmit(prompt('再发一句'), { env, detector: d, now: 310000, connection: TEST_CONNECTION });
  assert.match(again.systemMessage, /仅警告/);
  assert.equal(d.calls, 2, 'warn-mode still rechecks every prompt by default');
  assert.ok(fs.existsSync(path.join(dir, 'test-session.json')));
});

test('hook fail-open: detector errors are allowed and retried on the next prompt', async (t) => {
  const { env } = tempEnv(t);
  const d = fakeDetector(detection({ analysis: null, error: 'network down' }));
  const first = await handleUserPromptSubmit(prompt('你好'), { env, detector: d, now: 400000, connection: TEST_CONNECTION });
  assert.equal(first.decision, undefined);
  assert.match(first.systemMessage, /已放行/);
  assert.equal(readState('test-session', env).lastCheck.status, 'error');

  const withinRetry = await handleUserPromptSubmit(prompt('再试'), { env, detector: d, now: 410000, connection: TEST_CONNECTION });
  assert.match(withinRetry.systemMessage, /已放行/);
  assert.equal(d.calls, 2);

  const afterRetry = await handleUserPromptSubmit(prompt('五分钟后'), { env, detector: d, now: 400000 + 300_001, connection: TEST_CONNECTION });
  assert.match(afterRetry.systemMessage, /已放行/);
  assert.equal(d.calls, 3);
});

test('hook skips models outside settings.models and respects disable switch', async (t) => {
  const { env } = tempEnv(t);
  const d = fakeDetector(detection());
  const skipped = await handleUserPromptSubmit(prompt('你好', { model: 'gpt-5.4' }), { env, detector: d, now: 500000, connection: TEST_CONNECTION });
  assert.deepEqual(skipped, {});
  assert.equal(d.calls, 0);

  const disabled = await handleUserPromptSubmit(prompt('你好'), { env: { ...env, CODEX_FP_DISABLE: '1' }, detector: d, now: 500000, connection: TEST_CONNECTION });
  assert.deepEqual(disabled, {});
  assert.equal(d.calls, 0);
});

test('runFingerprint pins samples with a stable prompt_cache_key and redacts the key', async () => {
  const originalFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response('{}', { status: 200 });
  };
  try {
    const d = {
      builtAt: 'x',
      async detect() {
        await globalThis.fetch('http://example.invalid/v1/responses', {
          method: 'POST',
          body: JSON.stringify({ model: EXPECTED, input: 'probe' }),
        });
        await globalThis.fetch('http://example.invalid/v1/responses', {
          method: 'POST',
          body: JSON.stringify({ model: EXPECTED, input: 'probe-2' }),
        });
        return detection();
      },
    };
    const check = await runFingerprint({
      connection: { ...TEST_CONNECTION, apiKey: 'sk-relay-secret-value' },
      proxySetting: 'direct',
      model: 'openai/gpt-6.3-astra',
      sessionId: 'session-abc',
      detector: d,
      now: 123456,
      durationMs: 1,
    });
    const expectedKey = 'codex-fp-' + createHash('sha256').update('session-abc').digest('hex').slice(0, 24);
    assert.equal(check.status, 'healthy');
    assert.equal(check.checkedAtMs, 123456);
    assert.equal(check.expectedModel, EXPECTED);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].prompt_cache_key, expectedKey);
    assert.equal(bodies[1].prompt_cache_key, expectedKey);
    assert.ok(!JSON.stringify(check).includes('sk-relay-secret-value'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
