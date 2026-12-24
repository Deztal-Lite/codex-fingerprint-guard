import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONTINUE_WORDS = [
  '继续',
  '继续吧',
  '继续执行',
  'continue',
  '/continue',
  '放行',
  'override',
];

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  mode: 'block',
  provider: 'auto',
  baseUrl: '',
  apiKey: '',
  apiKeyEnv: '',
  authFile: '',
  proxy: 'auto',
  // 0 = check every prompt. A single conversation can be re-routed mid-session,
  // so fresh checks are the safe default; caching is opt-in.
  ttlMinutes: 0,
  retrySeconds: 0,
  count: 3,
  parallel: 3,
  effort: 'low',
  timeoutSeconds: 240,
  models: ['gpt-6.3-astra'],
  continueWords: DEFAULT_CONTINUE_WORDS,
  autoUpdateData: false,
});

const ALLOWED_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const TRUE_STRINGS = new Set(['1', 'true', 'on', 'yes']);
const FALSE_STRINGS = new Set(['0', 'false', 'off', 'no']);

function parseBooleanSetting(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (TRUE_STRINGS.has(normalized)) return true;
  if (FALSE_STRINGS.has(normalized)) return false;
  return undefined;
}

export function stateDir(env = process.env) {
  if (env.CODEX_FP_STATE_DIR) return path.resolve(env.CODEX_FP_STATE_DIR);
  return path.join(os.homedir(), '.codex', 'codex-fingerprint-guard');
}

export function settingsPath(env = process.env) {
  if (env.CODEX_FP_SETTINGS_FILE) return path.resolve(env.CODEX_FP_SETTINGS_FILE);
  return path.join(stateDir(env), 'settings.json');
}

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

/**
 * Read settings.json if the user created one, then apply the small set of
 * environment overrides reserved for automation and tests.
 */
export function readSettings(env = process.env) {
  let raw = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath(env), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed;
  } catch {
    // A missing or broken settings file falls back to safe defaults.
  }

  const merged = { ...DEFAULT_SETTINGS, ...raw };
  if (env.CODEX_FP_DISABLE === '1') merged.enabled = false;
  if (env.CODEX_FP_MODE) merged.mode = env.CODEX_FP_MODE;
  if (env.CODEX_FP_PROVIDER) merged.provider = env.CODEX_FP_PROVIDER;
  if (env.CODEX_FP_BASE_URL) merged.baseUrl = env.CODEX_FP_BASE_URL;
  if (env.CODEX_FP_API_KEY) merged.apiKey = env.CODEX_FP_API_KEY;
  if (env.CODEX_FP_API_KEY_ENV) merged.apiKeyEnv = env.CODEX_FP_API_KEY_ENV;
  if (env.CODEX_FP_AUTH_FILE) merged.authFile = env.CODEX_FP_AUTH_FILE;
  if (env.CODEX_FP_PROXY) merged.proxy = env.CODEX_FP_PROXY;
  if (env.CODEX_FP_TTL_MINUTES) merged.ttlMinutes = env.CODEX_FP_TTL_MINUTES;
  if (env.CODEX_FP_RETRY_SECONDS) merged.retrySeconds = env.CODEX_FP_RETRY_SECONDS;
  if (env.CODEX_FP_TIMEOUT_SECONDS) merged.timeoutSeconds = env.CODEX_FP_TIMEOUT_SECONDS;
  if (env.CODEX_FP_EFFORT) merged.effort = env.CODEX_FP_EFFORT;
  if (env.CODEX_FP_COUNT) merged.count = env.CODEX_FP_COUNT;
  if (env.CODEX_FP_PARALLEL) merged.parallel = env.CODEX_FP_PARALLEL;
  if (env.CODEX_FP_MODELS) {
    merged.models = String(env.CODEX_FP_MODELS).split(',').map((m) => m.trim()).filter(Boolean);
  }
  const envAutoUpdateData = parseBooleanSetting(env.CODEX_FP_AUTO_UPDATE);
  if (envAutoUpdateData !== undefined) merged.autoUpdateData = envAutoUpdateData;

  const settings = { ...merged };
  settings.enabled = settings.enabled !== false;
  settings.mode = settings.mode === 'warn' ? 'warn' : 'block';
  settings.provider = String(settings.provider || 'auto').trim().toLowerCase() || 'auto';
  settings.baseUrl = String(settings.baseUrl || '').trim();
  settings.apiKey = String(settings.apiKey || '').trim();
  settings.apiKeyEnv = String(settings.apiKeyEnv || '').trim();
  settings.authFile = String(settings.authFile || '').trim();
  settings.proxy = String(settings.proxy || 'auto').trim() || 'auto';
  settings.ttlMinutes = clampInt(settings.ttlMinutes, DEFAULT_SETTINGS.ttlMinutes, 0, 24 * 60);
  settings.retrySeconds = clampInt(settings.retrySeconds, DEFAULT_SETTINGS.retrySeconds, 0, 24 * 60 * 60);
  settings.timeoutSeconds = clampInt(settings.timeoutSeconds, DEFAULT_SETTINGS.timeoutSeconds, 10, 600);
  settings.count = clampInt(settings.count, DEFAULT_SETTINGS.count, 1, 3);
  settings.parallel = clampInt(settings.parallel, DEFAULT_SETTINGS.parallel, 1, settings.count);
  settings.effort = ALLOWED_EFFORTS.has(String(settings.effort)) ? String(settings.effort) : 'low';
  const autoUpdateData = parseBooleanSetting(settings.autoUpdateData);
  settings.autoUpdateData = autoUpdateData === undefined ? DEFAULT_SETTINGS.autoUpdateData : autoUpdateData;

  settings.models = Array.isArray(settings.models)
    ? settings.models.map((m) => String(m || '').trim()).filter(Boolean)
    : [];
  if (!settings.models.length) settings.models = [...DEFAULT_SETTINGS.models];

  settings.continueWords = Array.isArray(settings.continueWords)
    ? settings.continueWords.map((w) => String(w || '').trim()).filter(Boolean)
    : [...DEFAULT_CONTINUE_WORDS];
  if (!settings.continueWords.length) settings.continueWords = [...DEFAULT_CONTINUE_WORDS];

  return settings;
}

export function safeSessionId(sessionId) {
  const cleaned = String(sessionId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  return cleaned || 'default';
}

export function statePath(sessionId, env = process.env) {
  return path.join(stateDir(env), `${safeSessionId(sessionId)}.json`);
}

export function readState(sessionId, env = process.env) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(sessionId, env), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeState(sessionId, state, env = process.env) {
  const target = statePath(sessionId, env);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify({ ...state, version: 1, sessionId: safeSessionId(sessionId), updatedAt: new Date().toISOString() }, null, 2);
  try {
    fs.writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, target);
  } catch (err) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {}
    throw err;
  }
  return target;
}

export function patchState(sessionId, patch, env = process.env) {
  const previous = readState(sessionId, env) || { lastCheck: null, approvedAtMs: null };
  const next = { ...previous, ...patch };
  writeState(sessionId, next, env);
  return next;
}

export function listStateFiles(env = process.env) {
  try {
    return fs.readdirSync(stateDir(env))
      .filter((name) => name.endsWith('.json') && name !== 'settings.json')
      .map((name) => path.join(stateDir(env), name));
  } catch {
    return [];
  }
}

export function clearSessionState(sessionId, env = process.env) {
  try {
    fs.rmSync(statePath(sessionId, env), { force: true });
  } catch {}
}
