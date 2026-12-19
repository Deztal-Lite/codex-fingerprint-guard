import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CHATGPT_CODEX_BASE_URL,
  OPENAI_API_BASE_URL,
  describeConnection,
  readCodexConfig,
  resolveConnection,
} from '../lib/provider.mjs';
import { runFingerprint } from '../lib/core.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fp-conn-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cleanEnv(dir, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('CODEX_FP_') || key === 'OPENAI_API_KEY') delete env[key];
  }
  return { ...env, CODEX_FP_STATE_DIR: dir, ...extra };
}

function fakeJwt(expSeconds, extra = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    exp: expSeconds,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-123', chatgpt_plan_type: 'plus', ...extra },
  })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function writeAuth(dir, token, refresh = 'refresh-dummy') {
  const authFile = path.join(dir, 'auth.json');
  fs.writeFileSync(authFile, JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      access_token: token,
      refresh_token: refresh,
      account_id: 'acct-123',
      id_token: fakeJwt(4102444800),
    },
    last_refresh: new Date().toISOString(),
  }));
  return authFile;
}

function writeConfig(dir, text) {
  const configPath = path.join(dir, 'config.toml');
  fs.writeFileSync(configPath, text);
  return configPath;
}

function healthyDetection() {
  return {
    challenges: [],
    samples: [1, 2, 3].map(() => ({ state: 'complete', count: 300, expected_count: 300, first_byte_ms: 1 })),
    analysis: {
      decision: 'scored',
      prediction: 'gpt-6.3-astra',
      prediction_name: 'gpt-6.3-astra',
      probability: 0.99,
      used_outputs: 3,
      results: [
        { model: 'gpt-6.3-astra', display_name: 'gpt-6.3-astra', probability: 0.99, score: 100 },
        { model: 'gpt-5.6-luna', display_name: 'gpt-5.6-luna', probability: 0.01, score: 1 },
      ],
    },
  };
}

test('readCodexConfig reads TOML and reports parse errors instead of throwing', (t) => {
  const dir = tmpDir(t);
  const env = cleanEnv(dir);
  writeConfig(dir, 'model = "gpt-6.3-astra"\nmodel_provider = "openai"\n[features]\nmemories = true\n');
  env.CODEX_FP_CODEX_CONFIG = path.join(dir, 'config.toml');
  const cfg = readCodexConfig(env);
  assert.equal(cfg.exists, true);
  assert.equal(cfg.error, null);
  assert.equal(cfg.config.model, 'gpt-6.3-astra');
  assert.equal(cfg.config.features.memories, true);

  writeConfig(dir, 'this is = = not toml');
  const bad = readCodexConfig(env);
  assert.equal(bad.exists, true);
  assert.match(bad.error, /解析失败/);
});

test('auto: default openai provider follows the Codex ChatGPT login', (t) => {
  const dir = tmpDir(t);
  const token = fakeJwt(4102444800);
  const authFile = writeAuth(dir, token);
  const env = cleanEnv(dir, { CODEX_FP_AUTH_FILE: path.join(dir, 'no-such-auth.json') });
  env.CODEX_FP_CODEX_CONFIG = writeConfig(dir, 'model = "gpt-6.3-astra"\n');
  // provider uses defaultAuthFile(env), so point CODEX_HOME at the auth file directory.
  env.CODEX_HOME = dir;
  delete env.CODEX_FP_AUTH_FILE;
  const conn = resolveConnection({ settings: { provider: 'auto' }, env });
  assert.equal(conn.ok, true, conn.error);
  assert.equal(conn.kind, 'codex-oauth');
  assert.equal(conn.baseUrl, CHATGPT_CODEX_BASE_URL);
  assert.equal(conn.accountId, 'acct-123');
  assert.equal(conn.apiKey, token);
  assert.equal(conn.auth.authFile, authFile);
  assert.match(conn.label, /plus/);
  assert.ok(!describeConnection(conn).includes(token));
});

test('auto: custom model_provider uses base_url + env_key + header maps', (t) => {
  const dir = tmpDir(t);
  const env = cleanEnv(dir, {
    CODEX_HOME: dir,
    MY_PROVIDER_KEY: 'sk-custom-test',
    MY_HEADER_VALUE: 'from-env',
  });
  env.CODEX_FP_CODEX_CONFIG = writeConfig(dir, [
    'model = "gpt-6.3-astra"',
    'model_provider = "myproxy"',
    '',
    '[model_providers.myproxy]',
    'name = "My Proxy"',
    'base_url = "https://example.test/v1/"',
    'env_key = "MY_PROVIDER_KEY"',
    'wire_api = "responses"',
    'http_headers = { "X-Static" = "static-value" }',
    'env_http_headers = { "X-From-Env" = "MY_HEADER_VALUE" }',
    '',
  ].join('\n'));
  const conn = resolveConnection({ settings: { provider: 'auto' }, env });
  assert.equal(conn.ok, true, conn.error);
  assert.equal(conn.kind, 'custom');
  assert.equal(conn.baseUrl, 'https://example.test/v1');
  assert.equal(conn.apiKey, 'sk-custom-test');
  assert.equal(conn.headers['X-Static'], 'static-value');
  assert.equal(conn.headers['X-From-Env'], 'from-env');
  assert.equal(conn.provider, 'myproxy');
  assert.match(conn.source, /codex-config/);
});

test('auto: missing env_key is an actionable error, not a silent fallback', (t) => {
  const dir = tmpDir(t);
  const env = cleanEnv(dir, { CODEX_HOME: dir });
  env.CODEX_FP_CODEX_CONFIG = writeConfig(dir, [
    'model_provider = "myproxy"',
    '[model_providers.myproxy]',
    'base_url = "https://example.test/v1"',
    'env_key = "MISSING_PROVIDER_KEY"',
  ].join('\n'));
  const conn = resolveConnection({ settings: { provider: 'auto' }, env });
  assert.equal(conn.ok, false);
  assert.match(conn.error, /MISSING_PROVIDER_KEY/);
});

test('auto: custom provider with requires_openai_auth uses the Codex login', (t) => {
  const dir = tmpDir(t);
  const token = fakeJwt(4102444800);
  writeAuth(dir, token);
  const env = cleanEnv(dir, { CODEX_HOME: dir });
  env.CODEX_FP_CODEX_CONFIG = writeConfig(dir, [
    'model_provider = "gateway"',
    '[model_providers.gateway]',
    'name = "Gateway"',
    'base_url = "https://gateway.example/codex"',
    'requires_openai_auth = true',
  ].join('\n'));
  const conn = resolveConnection({ settings: { provider: 'auto' }, env });
  assert.equal(conn.ok, true, conn.error);
  assert.equal(conn.kind, 'codex-oauth');
  assert.equal(conn.baseUrl, 'https://gateway.example/codex');
  assert.equal(conn.provider, 'gateway');
});

test('auto: openai default can fall back to OPENAI_API_KEY when there is no login', (t) => {
  const dir = tmpDir(t);
  const env = cleanEnv(dir, { CODEX_HOME: dir, OPENAI_API_KEY: 'sk-openai-env-test' });
  env.CODEX_FP_CODEX_CONFIG = writeConfig(dir, 'model = "gpt-6.3-astra"\n');
  const conn = resolveConnection({ settings: { provider: 'auto' }, env });
  assert.equal(conn.ok, true, conn.error);
  assert.equal(conn.kind, 'custom');
  assert.equal(conn.baseUrl, OPENAI_API_BASE_URL);
  assert.equal(conn.apiKey, 'sk-openai-env-test');
});

test('provider=chatgpt ignores a custom model_provider; provider=custom needs baseUrl', (t) => {
  const dir = tmpDir(t);
  writeAuth(dir, fakeJwt(4102444800));
  const env = cleanEnv(dir, { CODEX_HOME: dir });
  env.CODEX_FP_CODEX_CONFIG = writeConfig(dir, [
    'model_provider = "myproxy"',
    '[model_providers.myproxy]',
    'base_url = "https://example.test/v1"',
  ].join('\n'));

  const forced = resolveConnection({ settings: { provider: 'chatgpt' }, env });
  assert.equal(forced.ok, true, forced.error);
  assert.equal(forced.kind, 'codex-oauth');
  assert.equal(forced.baseUrl, CHATGPT_CODEX_BASE_URL);

  // No custom provider in config → provider=custom has no baseUrl to use.
  writeConfig(dir, 'model = "gpt-6.3-astra"\n');
  const customNoUrl = resolveConnection({ settings: { provider: 'custom' }, env });
  assert.equal(customNoUrl.ok, false);
  assert.match(customNoUrl.error, /base_url|base URL|baseUrl/i);
});

test('settings.baseUrl + apiKey wins over config and is reported as custom', (t) => {
  const dir = tmpDir(t);
  const env = cleanEnv(dir, { CODEX_HOME: dir });
  env.CODEX_FP_CODEX_CONFIG = writeConfig(dir, 'model_provider = "openai"\n');
  const conn = resolveConnection({
    settings: { provider: 'auto', baseUrl: 'https://direct.example/v1', apiKey: 'sk-settings-test' },
    env,
  });
  assert.equal(conn.ok, true, conn.error);
  assert.equal(conn.kind, 'custom');
  assert.equal(conn.baseUrl, 'https://direct.example/v1');
  assert.equal(conn.apiKey, 'sk-settings-test');
});

test('bad provider and malformed config both yield clear errors', (t) => {
  const dir = tmpDir(t);
  const env = cleanEnv(dir, { CODEX_HOME: dir });
  env.CODEX_FP_CODEX_CONFIG = writeConfig(dir, 'model = "gpt-6.3-astra"\n');
  const bad = resolveConnection({ settings: { provider: 'wat' }, env });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /provider/i);

  env.CODEX_FP_CODEX_CONFIG = writeConfig(dir, 'a = = bad');
  const cfg = resolveConnection({ settings: { provider: 'auto' }, env });
  assert.equal(cfg.ok, false);
  assert.match(cfg.error, /解析失败/);
});

test('OAuth run adds Codex headers/body, pins cache key, refreshes once on 401 and redacts tokens', async () => {
  const oldToken = fakeJwt(4102444800);
  const newToken = fakeJwt(4102444900);
  const calls = [];
  const authCalls = [];
  let first = true;
  const auth = {
    async getAccessToken({ force = false, usedAccessToken = null } = {}) {
      authCalls.push({ force, usedAccessToken });
      return { accessToken: force ? newToken : oldToken, accountId: 'acct-123', expiryMs: 4102444800000, plan: 'plus', refreshed: force };
    },
  };
  const connection = {
    ok: true,
    kind: 'codex-oauth',
    provider: 'openai',
    label: 'ChatGPT 登录（plus）',
    baseUrl: 'https://chatgpt.example/backend-api/codex',
    apiKey: oldToken,
    auth,
    headers: { 'X-Extra': 'custom' },
    accountId: 'acct-123',
    source: 'test',
    warnings: [],
  };
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    if (first) {
      first = false;
      return new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401 });
    }
    return new Response('not consumed by fake detector', { status: 200 });
  };
  const detector = {
    builtAt: 'x',
    async detect() {
      const res = await globalThis.fetch('https://chatgpt.example/backend-api/codex/responses', {
        method: 'POST',
        headers: { authorization: `Bearer ${oldToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'probe', reasoning: { effort: 'low' }, stream: true }),
      });
      assert.equal(res.status, 200);
      // ChatGPT's Codex backend streams SSE without a Content-Type. The wrapper
      // must restore it, otherwise lmfpd-sdk falls into its JSON branch.
      assert.equal(res.headers.get('content-type'), 'text/event-stream');
      return healthyDetection();
    },
  };

  const check = await runFingerprint({
    connection,
    proxySetting: 'direct',
    model: 'gpt-6.3-astra',
    effort: 'low',
    sessionId: 'session-oauth-test',
    detector,
    now: 123456,
  });

  assert.equal(check.status, 'healthy', check.error);
  assert.equal(check.via, 'ChatGPT 登录（plus）');
  assert.equal(check.checkedAtMs, 123456);
  assert.equal(authCalls.length, 2);
  assert.equal(authCalls[0].force, false);
  assert.equal(authCalls[1].force, true);
  assert.equal(authCalls[1].usedAccessToken, oldToken);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.match(call.url, /\/backend-api\/codex\/responses$/);
    assert.equal(call.body.store, false);
    assert.equal(call.body.stream, true);
    assert.ok(call.body.include.includes('reasoning.encrypted_content'));
    assert.equal(call.body.reasoning.summary, 'auto');
    assert.match(call.body.prompt_cache_key, /^codex-fp-[0-9a-f]{24}$/);
    assert.equal(call.headers.get('originator'), 'codex_cli_rs');
    assert.equal(call.headers.get('openai-beta'), 'responses=experimental');
    assert.equal(call.headers.get('chatgpt-account-id'), 'acct-123');
    assert.equal(call.headers.get('x-extra'), 'custom');
    assert.equal(call.headers.get('session_id'), call.body.prompt_cache_key);
  }
  assert.equal(calls[0].headers.get('authorization'), `Bearer ${oldToken}`);
  assert.equal(calls[1].headers.get('authorization'), `Bearer ${newToken}`);
  assert.ok(!JSON.stringify(check).includes(oldToken));
  assert.ok(!JSON.stringify(check).includes(newToken));
});
