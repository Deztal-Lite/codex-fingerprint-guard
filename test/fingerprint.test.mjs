import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  classifyDetection,
  dataCachePath,
  getDetector,
  isContinueWord,
  runFingerprint,
} from '../lib/core.mjs';
import {
  DATA_REFRESH_INTERVAL_MS,
  DATA_UPDATE_LOCK_STALE_MS,
  SDK_CACHE_TTL_SECONDS,
  isNewerBuiltAt,
  lastCheckPath,
  loadDetectorWithAutoUpdate,
  updateLockPath,
  verifyCacheIntegrity,
} from '../lib/data-update.mjs';
import { handleUserPromptSubmit } from '../lib/hook-runner.mjs';
import { readSettings, readState, settingsPath } from '../lib/state.mjs';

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
    'CODEX_FP_API_KEY_ENV', 'CODEX_FP_AUTH_FILE', 'CODEX_FP_PROXY', 'CODEX_FP_AUTO_UPDATE',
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
  const d = await getDetector({ cache: dataCachePath(), ttl: SDK_CACHE_TTL_SECONDS });
  assert.equal(d.builtAt, '2026-12-18T17:45:14.810Z');
  assert.equal(typeof d.detect, 'function');
});

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function tempCache(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-relay-fp-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'lmfpd-data.bin');
}

function markChecked(cache, when) {
  fs.writeFileSync(lastCheckPath(cache), '');
  fs.utimesSync(lastCheckPath(cache), when, when);
}

function makeCacheBytes(label, { badHash = false, builtAt = '2026-12-22T07:32:45.044Z' } = {}) {
  const detector = Buffer.from(label, 'utf8');
  const digest = createHash('sha256').update(detector).digest('hex');
  const bundle = Buffer.from(JSON.stringify({
    schema: 'lmfpd-data-v1',
    detector_schema: 'shared-detector-v2',
    built_at: builtAt,
    models: [{ id: 'unit-test-model' }],
    files: {
      'shared_detector.bin': {
        sha256: badHash ? '0'.repeat(64) : digest,
      },
    },
  }), 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bundle.length, 0);
  return Buffer.concat([length, bundle, detector]);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function readBuiltAtFromCache(file) {
  const bytes = fs.readFileSync(file);
  const length = bytes.readUInt32LE(0);
  return JSON.parse(bytes.subarray(4, 4 + length).toString('utf8')).built_at;
}

function runNodeScript(script, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function isRemoteSource(options) {
  return Array.isArray(options.source) && options.source.length > 0;
}

test('auto-update: disabled by default loads the offline cache without stat or source', async (t) => {
  const cache = tempCache(t);
  fs.writeFileSync(cache, 'offline-snapshot');
  const oldTime = new Date('2020-01-01T00:00:00.000Z');
  fs.utimesSync(cache, oldTime, oldTime);
  const originalMtime = fs.statSync(cache).mtimeMs;
  const originalStat = fsPromises.stat;
  let statCalls = 0;
  fsPromises.stat = async (...args) => {
    statCalls += 1;
    return originalStat(...args);
  };
  try {
    for (const enabledOptions of [{}, { enabled: false }]) {
      const calls = [];
      const load = async (options) => {
        calls.push(options);
        return { builtAt: '2026-12-18T17:45:14.810Z' };
      };
      const detector = await loadDetectorWithAutoUpdate({
        cache,
        now: oldTime.getTime() + 30 * ONE_DAY_MS,
        refreshIntervalMs: DATA_REFRESH_INTERVAL_MS,
        load,
        ...enabledOptions,
      });
      assert.equal(detector.builtAt, '2026-12-18T17:45:14.810Z');
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0], { source: [], cache, ttl: SDK_CACHE_TTL_SECONDS });
    }
  } finally {
    fsPromises.stat = originalStat;
  }
  assert.equal(statCalls, 0);
  assert.equal(fs.readFileSync(cache, 'utf8'), 'offline-snapshot');
  assert.equal(fs.statSync(cache).mtimeMs, originalMtime);
});

test('auto-update: disabled never falls back to an update source when local cache fails', async (t) => {
  const cache = tempCache(t);
  const calls = [];
  const load = async (options) => {
    calls.push(options);
    if (isRemoteSource(options)) throw new Error('network must not be used');
    throw new Error('local cache missing');
  };
  await assert.rejects(
    loadDetectorWithAutoUpdate({ cache, enabled: false, load }),
    /local cache missing/,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].source, []);
});

test('readSettings: autoUpdateData defaults off, accepts booleans, and rejects invalid values', (t) => {
  const { env } = tempEnv(t);
  assert.equal(readSettings(env).autoUpdateData, false);

  fs.writeFileSync(settingsPath(env), JSON.stringify({ autoUpdateData: true }));
  assert.equal(readSettings(env).autoUpdateData, true);

  fs.writeFileSync(settingsPath(env), JSON.stringify({ autoUpdateData: 'not-a-boolean' }));
  assert.equal(readSettings(env).autoUpdateData, false);
});

test('readSettings: CODEX_FP_AUTO_UPDATE overrides settings only when valid', (t) => {
  const { env } = tempEnv(t);
  fs.writeFileSync(settingsPath(env), JSON.stringify({ autoUpdateData: false }));
  assert.equal(readSettings({ ...env, CODEX_FP_AUTO_UPDATE: '1' }).autoUpdateData, true);

  fs.writeFileSync(settingsPath(env), JSON.stringify({ autoUpdateData: true }));
  assert.equal(readSettings({ ...env, CODEX_FP_AUTO_UPDATE: '0' }).autoUpdateData, false);
  assert.equal(readSettings({ ...env, CODEX_FP_AUTO_UPDATE: 'maybe' }).autoUpdateData, true);

  fs.writeFileSync(settingsPath(env), JSON.stringify({ autoUpdateData: false }));
  assert.equal(readSettings({ ...env, CODEX_FP_AUTO_UPDATE: 'maybe' }).autoUpdateData, false);
});

test('auto-update: builtAt comparison rejects invalid fresh timestamps and accepts recovery from invalid current', () => {
  assert.equal(isNewerBuiltAt('2026-12-22T07:32:45.044Z', '2026-12-18T17:45:14.810Z'), true);
  assert.equal(isNewerBuiltAt('bad', '2026-12-18T17:45:14.810Z'), false);
  assert.equal(isNewerBuiltAt('2026-12-22T07:32:45.044Z', 'bad'), true);
});

test('auto-update: fresh check stamp skips the public data hosts', async (t) => {
  const cache = tempCache(t);
  fs.writeFileSync(cache, 'old-cache');
  const checkedAt = new Date('2026-12-24T00:00:00.000Z');
  markChecked(cache, checkedAt);
  const calls = [];
  const load = async (options) => {
    calls.push(options);
    return { builtAt: '2026-12-18T17:45:14.810Z' };
  };
  const detector = await loadDetectorWithAutoUpdate({
    cache,
    enabled: true,
    now: checkedAt.getTime() + 60 * 60 * 1000,
    refreshIntervalMs: DATA_REFRESH_INTERVAL_MS,
    load,
  });
  assert.equal(detector.builtAt, '2026-12-18T17:45:14.810Z');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { source: [], cache, ttl: SDK_CACHE_TTL_SECONDS });
});

test('auto-update: first enabled detection checks immediately when no stamp exists', async (t) => {
  const cache = tempCache(t);
  fs.writeFileSync(cache, 'freshly-installed');
  const now = Date.now();
  const downloaded = makeCacheBytes('first-check');
  let remoteCalls = 0;
  const load = async (options) => {
    if (isRemoteSource(options)) {
      remoteCalls += 1;
      fs.writeFileSync(options.cache, downloaded);
      return { builtAt: '2026-12-22T07:32:45.044Z' };
    }
    return { builtAt: '2026-12-18T17:45:14.810Z' };
  };
  const detector = await loadDetectorWithAutoUpdate({
    cache,
    enabled: true,
    now,
    refreshIntervalMs: DATA_REFRESH_INTERVAL_MS,
    load,
  });
  assert.equal(detector.builtAt, '2026-12-22T07:32:45.044Z');
  assert.equal(remoteCalls, 1);
  assert.deepEqual(fs.readFileSync(cache), downloaded);
  assert.ok(Math.abs(fs.statSync(lastCheckPath(cache)).mtimeMs - now) < 100);
});

test('auto-update: stale check stamp replaces atomically with a newer valid upstream snapshot', async (t) => {
  const cache = tempCache(t);
  fs.writeFileSync(cache, 'old-binary');
  const startedAt = new Date('2026-12-20T00:00:00.000Z');
  markChecked(cache, startedAt);
  const now = startedAt.getTime() + ONE_DAY_MS + 60 * 1000;
  const calls = [];
  const downloaded = makeCacheBytes('new-binary');
  let stagingPath = '';
  const load = async (options) => {
    calls.push(options);
    if (isRemoteSource(options)) {
      stagingPath = options.cache;
      fs.writeFileSync(options.cache, downloaded);
      return { builtAt: '2026-12-22T07:32:45.044Z' };
    }
    return { builtAt: '2026-12-18T17:45:14.810Z' };
  };
  const detector = await loadDetectorWithAutoUpdate({
    cache,
    enabled: true,
    now,
    refreshIntervalMs: DATA_REFRESH_INTERVAL_MS,
    load,
  });
  assert.equal(detector.builtAt, '2026-12-22T07:32:45.044Z');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].source, []);
  assert.equal(calls[1].source[0], 'https://lm.ikale.io/data/');
  assert.ok(calls[1].cache.startsWith(`${cache}.update-`));
  assert.deepEqual(calls[2].source, []);
  assert.notEqual(stagingPath, cache);
  assert.equal(fs.existsSync(stagingPath), false);
  assert.deepEqual(fs.readFileSync(cache), downloaded);
  assert.ok(Math.abs(fs.statSync(lastCheckPath(cache)).mtimeMs - now) < 100);
});

test('auto-update: an older mirror snapshot never downgrades the bundled cache', async (t) => {
  const cache = tempCache(t);
  fs.writeFileSync(cache, 'bundled-newer');
  const oldTime = new Date('2026-12-10T00:00:00.000Z');
  markChecked(cache, oldTime);
  const now = oldTime.getTime() + 2 * ONE_DAY_MS;
  let stagingPath = '';
  const load = async (options) => {
    if (isRemoteSource(options)) {
      stagingPath = options.cache;
      fs.writeFileSync(options.cache, makeCacheBytes('mirror-older'));
      return { builtAt: '2026-11-12T18:48:30.723628+00:00' };
    }
    return { builtAt: '2026-12-18T17:45:14.810Z' };
  };
  const detector = await loadDetectorWithAutoUpdate({
    cache,
    enabled: true,
    now,
    refreshIntervalMs: DATA_REFRESH_INTERVAL_MS,
    load,
  });
  assert.equal(detector.builtAt, '2026-12-18T17:45:14.810Z');
  assert.equal(fs.existsSync(stagingPath), false);
  assert.equal(fs.readFileSync(cache, 'utf8'), 'bundled-newer');
  assert.ok(Math.abs(fs.statSync(lastCheckPath(cache)).mtimeMs - now) < 100);
});

test('auto-update: checksum mismatch keeps the old cache and backs off', async (t) => {
  const cache = tempCache(t);
  fs.writeFileSync(cache, 'known-good');
  const oldTime = new Date('2026-12-10T00:00:00.000Z');
  markChecked(cache, oldTime);
  const now = oldTime.getTime() + 2 * ONE_DAY_MS;
  const load = async (options) => {
    if (isRemoteSource(options)) {
      fs.writeFileSync(options.cache, makeCacheBytes('tampered', { badHash: true }));
      return { builtAt: '2026-12-22T07:32:45.044Z' };
    }
    return { builtAt: '2026-12-18T17:45:14.810Z' };
  };
  const detector = await loadDetectorWithAutoUpdate({
    cache,
    enabled: true,
    now,
    refreshIntervalMs: DATA_REFRESH_INTERVAL_MS,
    load,
  });
  assert.equal(detector.builtAt, '2026-12-18T17:45:14.810Z');
  assert.equal(fs.readFileSync(cache, 'utf8'), 'known-good');
  assert.ok(Math.abs(fs.statSync(lastCheckPath(cache)).mtimeMs - now) < 100);
});

test('auto-update: a failed check keeps the old cache and backs off', async (t) => {
  const cache = tempCache(t);
  fs.writeFileSync(cache, 'old-working');
  const oldTime = new Date('2026-12-10T00:00:00.000Z');
  markChecked(cache, oldTime);
  const now = oldTime.getTime() + 2 * ONE_DAY_MS;
  const calls = [];
  const load = async (options) => {
    calls.push(options);
    if (isRemoteSource(options)) throw new Error('offline');
    return { builtAt: '2026-12-18T17:45:14.810Z' };
  };
  const detector = await loadDetectorWithAutoUpdate({
    cache,
    enabled: true,
    now,
    refreshIntervalMs: DATA_REFRESH_INTERVAL_MS,
    load,
  });
  assert.equal(detector.builtAt, '2026-12-18T17:45:14.810Z');
  assert.equal(fs.readFileSync(cache, 'utf8'), 'old-working');
  assert.equal(calls.filter(isRemoteSource).length, 1);
  assert.ok(Math.abs(fs.statSync(lastCheckPath(cache)).mtimeMs - now) < 100);

  const afterFirst = calls.length;
  await loadDetectorWithAutoUpdate({
    cache,
    enabled: true,
    now: now + 60 * 60 * 1000,
    refreshIntervalMs: DATA_REFRESH_INTERVAL_MS,
    load,
  });
  assert.equal(calls.length, afterFirst + 1);
  assert.equal(calls.filter(isRemoteSource).length, 1);
});

test('auto-update: a missing cache is downloaded via staging and verified before install', async (t) => {
  const cache = tempCache(t);
  const calls = [];
  const downloaded = makeCacheBytes('downloaded');
  const load = async (options) => {
    calls.push(options);
    if (isRemoteSource(options)) {
      fs.writeFileSync(options.cache, downloaded);
      return { builtAt: '2026-12-22T07:32:45.044Z' };
    }
    if (!fs.existsSync(options.cache)) throw new Error('missing local cache');
    return { builtAt: '2026-12-18T17:45:14.810Z' };
  };
  const now = Date.now();
  const detector = await loadDetectorWithAutoUpdate({
    cache,
    enabled: true,
    now,
    refreshIntervalMs: DATA_REFRESH_INTERVAL_MS,
    load,
  });
  assert.equal(detector.builtAt, '2026-12-22T07:32:45.044Z');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].source, []);
  assert.equal(calls[1].source[0], 'https://lm.ikale.io/data/');
  assert.deepEqual(calls[2].source, []);
  assert.deepEqual(fs.readFileSync(cache), downloaded);
  assert.ok(Math.abs(fs.statSync(lastCheckPath(cache)).mtimeMs - now) < 100);
});

test('auto-update: missing cache with failed download records check stamp and backs off for 24 hours', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-relay-fp-missing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cache = path.join(root, 'nested', 'lmfpd-data.bin');
  const now = new Date('2026-12-24T12:00:00.000Z').getTime();
  const downloaded = makeCacheBytes('recovered', { builtAt: '2026-12-22T07:32:45.044Z' });
  let shouldFailRemote = true;
  let remoteCalls = 0;
  const load = async (options) => {
    if (isRemoteSource(options)) {
      remoteCalls += 1;
      if (shouldFailRemote) throw new Error('offline');
      fs.writeFileSync(options.cache, downloaded);
      return { builtAt: '2026-12-22T07:32:45.044Z' };
    }
    if (!fs.existsSync(options.cache)) throw new Error('missing local cache');
    return { builtAt: readBuiltAtFromCache(options.cache) };
  };

  await assert.rejects(
    loadDetectorWithAutoUpdate({ cache, enabled: true, now, load }),
    /offline/,
  );
  assert.equal(remoteCalls, 1);
  assert.ok(fs.existsSync(lastCheckPath(cache)));
  assert.ok(Math.abs(fs.statSync(lastCheckPath(cache)).mtimeMs - now) < 100);
  assert.equal(fs.existsSync(updateLockPath(cache)), false);

  await assert.rejects(
    loadDetectorWithAutoUpdate({ cache, enabled: true, now: now + 60 * 60 * 1000, load }),
    /missing local cache/,
  );
  assert.equal(remoteCalls, 1);

  shouldFailRemote = false;
  const later = now + ONE_DAY_MS + 60 * 1000;
  const detector = await loadDetectorWithAutoUpdate({ cache, enabled: true, now: later, load });
  assert.equal(detector.builtAt, '2026-12-22T07:32:45.044Z');
  assert.equal(remoteCalls, 2);
  assert.deepEqual(fs.readFileSync(cache), downloaded);
  assert.ok(Math.abs(fs.statSync(lastCheckPath(cache)).mtimeMs - later) < 100);
  assert.equal(fs.existsSync(updateLockPath(cache)), false);
});

test('auto-update: corrupted cache with failed download records check stamp and backs off for 24 hours', async (t) => {
  const cache = tempCache(t);
  fs.writeFileSync(cache, 'corrupted-bytes');
  const now = new Date('2026-12-24T12:00:00.000Z').getTime();
  let remoteCalls = 0;
  const load = async (options) => {
    if (isRemoteSource(options)) {
      remoteCalls += 1;
      throw new Error('download failed');
    }
    throw new Error('corrupt cache');
  };

  await assert.rejects(
    loadDetectorWithAutoUpdate({ cache, enabled: true, now, load }),
    /download failed/,
  );
  assert.equal(remoteCalls, 1);
  assert.equal(fs.readFileSync(cache, 'utf8'), 'corrupted-bytes');
  assert.ok(fs.existsSync(lastCheckPath(cache)));
  assert.ok(Math.abs(fs.statSync(lastCheckPath(cache)).mtimeMs - now) < 100);
  assert.equal(fs.existsSync(updateLockPath(cache)), false);

  await assert.rejects(
    loadDetectorWithAutoUpdate({ cache, enabled: true, now: now + 60 * 60 * 1000, load }),
    /corrupt cache/,
  );
  assert.equal(remoteCalls, 1);
});

test('auto-update: concurrent check skips duplicate download while another check holds the update lock', async (t) => {
  const cache = tempCache(t);
  const initial = makeCacheBytes('initial', { builtAt: '2026-12-18T17:45:14.810Z' });
  const fresh = makeCacheBytes('fresh', { builtAt: '2026-12-22T07:32:45.044Z' });
  fs.writeFileSync(cache, initial);
  const oldTime = new Date('2026-12-20T00:00:00.000Z');
  markChecked(cache, oldTime);
  const now = oldTime.getTime() + ONE_DAY_MS + 60 * 1000;

  const downloadStarted = deferred();
  const releaseDownload = deferred();
  let remoteCalls = 0;
  const load = async (options) => {
    if (isRemoteSource(options)) {
      remoteCalls += 1;
      downloadStarted.resolve();
      await releaseDownload.promise;
      fs.writeFileSync(options.cache, fresh);
      return { builtAt: '2026-12-22T07:32:45.044Z' };
    }
    return { builtAt: readBuiltAtFromCache(options.cache) };
  };

  const firstPromise = loadDetectorWithAutoUpdate({ cache, enabled: true, now, load });
  await downloadStarted.promise;
  assert.equal(fs.existsSync(updateLockPath(cache)), true);

  const second = await loadDetectorWithAutoUpdate({ cache, enabled: true, now, load });
  assert.equal(second.builtAt, '2026-12-18T17:45:14.810Z');
  assert.equal(remoteCalls, 1);

  releaseDownload.resolve();
  const first = await firstPromise;
  assert.equal(first.builtAt, '2026-12-22T07:32:45.044Z');
  assert.equal(remoteCalls, 1);
  assert.deepEqual(fs.readFileSync(cache), fresh);
  assert.equal(fs.existsSync(updateLockPath(cache)), false);
});

test('auto-update: double-checked stamp under lock prevents duplicate download and downgrade after both pass initial check', async (t) => {
  const cache = tempCache(t);
  fs.writeFileSync(cache, makeCacheBytes('initial', { builtAt: '2026-12-18T17:45:14.810Z' }));
  const freshNewer = makeCacheBytes('newer', { builtAt: '2026-12-22T07:32:45.044Z' });
  const freshOlder = makeCacheBytes('older-mirror', { builtAt: '2026-12-20T07:32:45.044Z' });
  const now = new Date('2026-12-24T12:00:00.000Z').getTime();

  let remoteCalls = 0;
  const loadNewer = async (options) => {
    if (isRemoteSource(options)) {
      remoteCalls += 1;
      fs.writeFileSync(options.cache, freshNewer);
      return { builtAt: '2026-12-22T07:32:45.044Z' };
    }
    return { builtAt: readBuiltAtFromCache(options.cache) };
  };
  const loadOlder = async (options) => {
    if (isRemoteSource(options)) {
      remoteCalls += 1;
      fs.writeFileSync(options.cache, freshOlder);
      return { builtAt: '2026-12-20T07:32:45.044Z' };
    }
    return { builtAt: readBuiltAtFromCache(options.cache) };
  };

  const originalStat = fsPromises.stat;
  let injectedFirst = false;
  fsPromises.stat = async (target, ...rest) => {
    if (!injectedFirst && target === lastCheckPath(cache)) {
      injectedFirst = true;
      const err = await originalStat(target, ...rest).then(() => null, (e) => e);
      // Simulate process 1 acquiring the lock, completing the upgrade, touching
      // .last-check, and releasing the lock right after process 2 saw no stamp.
      const first = await loadDetectorWithAutoUpdate({ cache, enabled: true, now, load: loadNewer });
      assert.equal(first.builtAt, '2026-12-22T07:32:45.044Z');
      if (err) throw err;
    }
    return originalStat(target, ...rest);
  };
  let second;
  try {
    second = await loadDetectorWithAutoUpdate({ cache, enabled: true, now, load: loadOlder });
  } finally {
    fsPromises.stat = originalStat;
  }

  assert.equal(injectedFirst, true);
  assert.equal(second.builtAt, '2026-12-22T07:32:45.044Z');
  assert.equal(remoteCalls, 1);
  assert.equal(readBuiltAtFromCache(cache), '2026-12-22T07:32:45.044Z');
  assert.equal(fs.existsSync(updateLockPath(cache)), false);
});

test('auto-update: two independent processes checking concurrently download once and never downgrade', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-relay-fp-mp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = path.join(dir, 'lmfpd-data.bin');
  const logFile = path.join(dir, 'remote-downloads.log');
  const readyDir = path.join(dir, 'ready');
  const goFile = path.join(dir, 'go');
  fs.mkdirSync(readyDir, { recursive: true });
  fs.writeFileSync(cache, makeCacheBytes('initial', { builtAt: '2026-12-18T17:45:14.810Z' }));
  const now = new Date('2026-12-24T12:00:00.000Z').getTime();
  const moduleUrl = pathToFileURL(path.resolve('lib/data-update.mjs')).href;

  const workerScript = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { createHash } from 'node:crypto';
    import { loadDetectorWithAutoUpdate } from ${JSON.stringify(moduleUrl)};

    const [id, cache, logFile, readyDir, goFile, builtAt, delayMsStr, nowStr] = process.argv.slice(1);
    const delayMs = Number(delayMsStr);
    const now = Number(nowStr);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    function makeBytes(label, ts) {
      const detector = Buffer.from(label, 'utf8');
      const sha256 = createHash('sha256').update(detector).digest('hex');
      const bundle = Buffer.from(JSON.stringify({
        schema: 'lmfpd-data-v1',
        detector_schema: 'shared-detector-v2',
        built_at: ts,
        models: [{ id: 'unit-test-model' }],
        files: { 'shared_detector.bin': { sha256 } },
      }), 'utf8');
      const len = Buffer.alloc(4);
      len.writeUInt32LE(bundle.length, 0);
      return Buffer.concat([len, bundle, detector]);
    }
    function readBuiltAt(file) {
      const bytes = fs.readFileSync(file);
      const len = bytes.readUInt32LE(0);
      return JSON.parse(bytes.subarray(4, 4 + len).toString('utf8')).built_at;
    }

    fs.writeFileSync(path.join(readyDir, id), String(process.pid));
    while (!fs.existsSync(goFile)) {
      await sleep(5);
    }

    const detector = await loadDetectorWithAutoUpdate({
      cache,
      enabled: true,
      now,
      load: async (options) => {
        if (Array.isArray(options.source) && options.source.length > 0) {
          fs.appendFileSync(logFile, id + ':' + builtAt + '\\n');
          await sleep(delayMs);
          fs.writeFileSync(options.cache, makeBytes('worker-' + id, builtAt));
          return { builtAt };
        }
        return { builtAt: readBuiltAt(options.cache) };
      },
    });
    console.log(JSON.stringify({ id, builtAt: detector.builtAt }));
  `;

  const w1 = runNodeScript(workerScript, ['1', cache, logFile, readyDir, goFile, '2026-12-22T07:32:45.044Z', '150', String(now)]);
  const w2 = runNodeScript(workerScript, ['2', cache, logFile, readyDir, goFile, '2026-12-20T07:32:45.044Z', '300', String(now)]);

  const deadline = Date.now() + 5000;
  while (fs.readdirSync(readyDir).length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(fs.readdirSync(readyDir).length, 2, 'both worker processes should signal ready');
  fs.writeFileSync(goFile, 'go');

  const [r1, r2] = await Promise.all([w1, w2]);
  assert.equal(r1.code, 0, r1.stderr);
  assert.equal(r2.code, 0, r2.stderr);

  const downloads = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  assert.equal(downloads.length, 1, `expected 1 remote download, got: ${downloads.join(', ')}`);
  const bundle = await verifyCacheIntegrity(cache);
  const expectedBuiltAt = downloads[0].slice(downloads[0].indexOf(':') + 1);
  assert.equal(bundle.built_at, expectedBuiltAt);
  assert.equal(fs.existsSync(updateLockPath(cache)), false);
  const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.update-'));
  assert.deepEqual(leftovers, []);
});

test('auto-update: reclaims stale update lock from dead process or expired mtime', async (t) => {
  // Subcase A: lock held by a dead PID.
  {
    const cache = tempCache(t);
    fs.writeFileSync(cache, makeCacheBytes('initial', { builtAt: '2026-12-18T17:45:14.810Z' }));
    const fresh = makeCacheBytes('fresh-dead-pid', { builtAt: '2026-12-22T07:32:45.044Z' });
    const deadChild = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const deadPid = deadChild.pid;
    await new Promise((resolve) => deadChild.on('exit', resolve));
    fs.writeFileSync(updateLockPath(cache), JSON.stringify({ pid: deadPid, token: 'dead' }), 'utf8');

    let remoteCalls = 0;
    const load = async (options) => {
      if (isRemoteSource(options)) {
        remoteCalls += 1;
        fs.writeFileSync(options.cache, fresh);
        return { builtAt: '2026-12-22T07:32:45.044Z' };
      }
      return { builtAt: readBuiltAtFromCache(options.cache) };
    };
    const detector = await loadDetectorWithAutoUpdate({ cache, enabled: true, now: Date.now(), load });
    assert.equal(detector.builtAt, '2026-12-22T07:32:45.044Z');
    assert.equal(remoteCalls, 1);
    assert.deepEqual(fs.readFileSync(cache), fresh);
    assert.equal(fs.existsSync(updateLockPath(cache)), false);
  }

  // Subcase B: lock held by a live PID but mtime exceeded DATA_UPDATE_LOCK_STALE_MS.
  {
    const cache = tempCache(t);
    fs.writeFileSync(cache, makeCacheBytes('initial', { builtAt: '2026-12-18T17:45:14.810Z' }));
    const fresh = makeCacheBytes('fresh-expired', { builtAt: '2026-12-22T07:32:45.044Z' });
    const lockFile = updateLockPath(cache);
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'old' }), 'utf8');
    const expired = new Date(Date.now() - DATA_UPDATE_LOCK_STALE_MS - 10 * 60 * 1000);
    fs.utimesSync(lockFile, expired, expired);

    let remoteCalls = 0;
    const load = async (options) => {
      if (isRemoteSource(options)) {
        remoteCalls += 1;
        fs.writeFileSync(options.cache, fresh);
        return { builtAt: '2026-12-22T07:32:45.044Z' };
      }
      return { builtAt: readBuiltAtFromCache(options.cache) };
    };
    const detector = await loadDetectorWithAutoUpdate({ cache, enabled: true, now: Date.now(), load });
    assert.equal(detector.builtAt, '2026-12-22T07:32:45.044Z');
    assert.equal(remoteCalls, 1);
    assert.deepEqual(fs.readFileSync(cache), fresh);
    assert.equal(fs.existsSync(lockFile), false);
  }
});

test('auto-update: stalled check whose lock was reclaimed does not overwrite a newer snapshot', async (t) => {
  const cache = tempCache(t);
  fs.writeFileSync(cache, makeCacheBytes('initial', { builtAt: '2026-12-18T17:45:14.810Z' }));
  const stalled = makeCacheBytes('stalled-older', { builtAt: '2026-12-20T07:32:45.044Z' });
  const winner = makeCacheBytes('winner-newer', { builtAt: '2026-12-23T07:32:45.044Z' });
  const now = new Date('2026-12-24T12:00:00.000Z').getTime();
  const winnerStamp = new Date(now + 1000);
  const lockFile = updateLockPath(cache);

  const started = deferred();
  const resume = deferred();
  const load = async (options) => {
    if (isRemoteSource(options)) {
      started.resolve();
      await resume.promise;
      fs.writeFileSync(options.cache, stalled);
      return { builtAt: '2026-12-20T07:32:45.044Z' };
    }
    return { builtAt: readBuiltAtFromCache(options.cache) };
  };

  const stalledPromise = loadDetectorWithAutoUpdate({ cache, enabled: true, now, load });
  await started.promise;

  // Simulate another process reclaiming the lock and installing a newer snapshot.
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'other-owner' }), 'utf8');
  fs.writeFileSync(cache, winner);
  markChecked(cache, winnerStamp);

  resume.resolve();
  const detector = await stalledPromise;
  assert.equal(detector.builtAt, '2026-12-23T07:32:45.044Z');
  assert.deepEqual(fs.readFileSync(cache), winner);
  assert.ok(Math.abs(fs.statSync(lastCheckPath(cache)).mtimeMs - winnerStamp.getTime()) < 100);
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, 'other-owner');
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
