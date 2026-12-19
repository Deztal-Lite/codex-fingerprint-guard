import fs from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { CodexAuth, authSnapshot, codexHome, defaultAuthFile } from './codex-auth.mjs';

export const CHATGPT_CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex';
export const OPENAI_API_BASE_URL = 'https://api.openai.com/v1';

function clean(value) {
  return String(value ?? '').trim();
}

function trimSlash(value) {
  return clean(value).replace(/\/+$/, '');
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function failed(error, extra = {}) {
  return {
    ok: false,
    kind: null,
    provider: '',
    label: '',
    baseUrl: '',
    apiKey: '',
    auth: null,
    headers: {},
    source: 'none',
    warnings: [],
    error,
    ...extra,
  };
}

/** Path of the Codex config.toml this process should follow. */
export function codexConfigPath(env = process.env) {
  if (env.CODEX_FP_CODEX_CONFIG) return path.resolve(String(env.CODEX_FP_CODEX_CONFIG));
  return path.join(codexHome(env), 'config.toml');
}

/**
 * Read the user's Codex config without ever modifying it. A missing file is
 * not an error: Codex's defaults (provider = openai) still apply.
 */
export function readCodexConfig(env = process.env) {
  const configPath = codexConfigPath(env);
  let exists = false;
  let text = '';
  try {
    text = fs.readFileSync(configPath, 'utf8');
    exists = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return {
        path: configPath,
        exists: false,
        config: {},
        error: `无法读取 Codex 配置 ${configPath}：${err?.message || String(err)}`,
      };
    }
  }

  if (!exists) return { path: configPath, exists: false, config: {}, error: null };
  try {
    const parsed = parseToml(text.replace(/^\uFEFF/, ''));
    return {
      path: configPath,
      exists: true,
      config: isObject(parsed) ? parsed : {},
      error: null,
    };
  } catch (err) {
    return {
      path: configPath,
      exists: true,
      config: {},
      error: `Codex 配置 ${configPath} 解析失败：${err?.message || String(err)}。请先让 Codex 能正常读取该文件。`,
    };
  }
}

function readHeaderMap(profile, env) {
  profile = profile || {};
  const headers = {};
  let error = null;
  if (isObject(profile.http_headers)) {
    for (const [name, value] of Object.entries(profile.http_headers)) {
      if (value === undefined || value === null) continue;
      headers[clean(name)] = String(value);
    }
  }
  if (isObject(profile.env_http_headers)) {
    for (const [name, variable] of Object.entries(profile.env_http_headers)) {
      const varName = clean(variable);
      if (!varName) continue;
      const value = env[varName];
      if (value === undefined || value === null || value === '') {
        error = error || `模型提供方要求环境变量 ${varName}（请求头 ${name}），但它没有设置。`;
      } else {
        headers[clean(name)] = String(value);
      }
    }
  }
  return { headers, error };
}

function warnForWireApi(profile, warnings) {
  const wire = clean(profile?.wire_api).toLowerCase();
  if (wire && wire !== 'responses') {
    warnings.push(`自定义提供方的 wire_api=${wire} 不是 responses；指纹检测仍按 Responses 协议调用，可能会失败。`);
  }
}

function oauthConnection({ authFile, baseUrl, label, source, headers = {}, warnings = [], provider = 'chatgpt' }) {
  const auth = new CodexAuth({ authFile });
  const snapshot = auth.snapshot();
  if (!snapshot.hasTokens) {
    const hint = snapshot.error ? `（${snapshot.error}）` : '';
    return failed(
      `没有找到可用的 ChatGPT 登录凭据${hint}。请先打开 Codex 并登录 ChatGPT，或使用 API key / 自定义提供方；登录文件：${authFile}`,
    );
  }
  const suffix = snapshot.plan ? `（${snapshot.plan}）` : '';
  warnings = [...warnings];
  if (!snapshot.refreshToken) {
    warnings.push('auth.json 中没有 refresh_token：access token 过期后将无法自动刷新，需要重新登录 Codex。');
  }
  return {
    ok: true,
    kind: 'codex-oauth',
    provider,
    label: `${label || 'ChatGPT 登录'}${suffix}`,
    baseUrl: trimSlash(baseUrl),
    apiKey: snapshot.accessToken,
    auth,
    headers,
    source,
    warnings,
    error: null,
    authFile,
    accountId: snapshot.accountId || '',
    plan: snapshot.plan || '',
  };
}

function customConnection({ baseUrl, apiKey, label, source, provider = 'custom', headers = {}, warnings = [] }) {
  if (!baseUrl) return failed('没有解析到模型提供方的 base_url。请在 Codex config.toml 的 model_providers 里配置 base_url，或设置 CODEX_FP_BASE_URL。');
  if (!apiKey) return failed('没有解析到 API key。请设置提供方要求的 env_key / CODEX_FP_API_KEY，或使用需要 ChatGPT 登录的提供方。');
  return {
    ok: true,
    kind: 'custom',
    provider,
    label: label || '自定义接口',
    baseUrl: trimSlash(baseUrl),
    apiKey,
    auth: null,
    headers,
    source,
    warnings,
    error: null,
  };
}

function resolveCustom({ profile, providerId, explicitBaseUrl, settings, env, source }) {
  const warnings = [];
  warnForWireApi(profile, warnings);
  const baseUrl = trimSlash(explicitBaseUrl || profile?.base_url);
  const providerLabel = clean(profile?.name) || providerId || '自定义接口';
  const headersResult = readHeaderMap(profile, env);
  if (headersResult.error) return failed(headersResult.error);
  const headers = { ...headersResult.headers };
  const authHeaders = { ...headers };

  // `requires_openai_auth` lets a custom provider use the Codex login instead of
  // a static API key.
  if (profile?.requires_openai_auth === true) {
    return oauthConnection({
      authFile: defaultAuthFile(env),
      baseUrl,
      label: providerLabel,
      source: `${source}:codex-login`,
      headers: authHeaders,
      warnings,
      provider: providerId || 'custom',
    });
  }

  let apiKey = clean(settings.apiKey);
  let keySource = apiKey ? 'settings.apiKey' : '';
  if (!apiKey) {
    const envName = clean(settings.apiKeyEnv);
    if (envName) {
      apiKey = clean(env[envName]);
      if (apiKey) keySource = `env ${envName}`;
    }
  }
  if (!apiKey) {
    const envName = clean(profile?.env_key);
    if (envName) {
      apiKey = clean(env[envName]);
      if (apiKey) keySource = `env ${envName}`;
      else {
        const extra = clean(profile?.env_key_instructions);
        return failed(
          `模型提供方 ${providerLabel} 需要环境变量 ${envName}，但当前没有设置它。${extra ? ` ${extra}` : ''} 也可以在 settings.json 中设置 apiKey 或 apiKeyEnv。`,
        );
      }
    }
  }
  if (!apiKey) {
    apiKey = clean(profile?.experimental_bearer_token);
    if (apiKey) keySource = 'provider experimental_bearer_token';
  }
  return customConnection({
    baseUrl,
    apiKey,
    label: `${providerLabel}${keySource ? '' : '（无 key）'}`,
    source,
    provider: providerId || 'custom',
    headers,
    warnings,
  });
}

/**
 * Resolve which upstream model API the fingerprint probe should call.
 *
 * Provider modes (settings/env `CODEX_FP_PROVIDER`):
 *   auto    - follow the user's Codex config/auth; default to the ChatGPT login
 *   chatgpt - force the Codex ChatGPT OAuth backend (no custom provider)
 *   custom  - force a custom base_url / API key
 *
 * The returned connection deliberately exposes `auth: CodexAuth` so core.mjs
 * can refresh a token and retry once on 401 without ever logging the token.
 */
export function resolveConnection({ settings = {}, env = process.env } = {}) {
  const mode = clean(settings.provider || env.CODEX_FP_PROVIDER || 'auto').toLowerCase();
  const explicitBaseUrl = trimSlash(settings.baseUrl || env.CODEX_FP_BASE_URL);
  const authFile = clean(settings.authFile) || defaultAuthFile(env);

  if (!['auto', 'chatgpt', 'custom'].includes(mode)) {
    return failed(`未知的 provider 设置：${mode}（只支持 auto / chatgpt / custom）`);
  }

  if (mode === 'chatgpt') {
    return oauthConnection({
      authFile,
      baseUrl: CHATGPT_CODEX_BASE_URL,
      label: 'ChatGPT 登录',
      source: 'settings:chatgpt',
      provider: 'openai',
    });
  }

  if (mode === 'custom') {
    const cfg = readCodexConfig(env);
    const activeId = clean(cfg.config?.model_provider);
    const profile = activeId && isObject(cfg.config?.model_providers)
      ? cfg.config.model_providers[activeId]
      : null;
    return resolveCustom({
      profile,
      providerId: activeId || 'custom',
      explicitBaseUrl,
      settings,
      env,
      source: 'settings:custom',
    });
  }

  // auto: a settings/env base URL explicitly asks for a custom endpoint.
  if (explicitBaseUrl) {
    const cfg = readCodexConfig(env);
    const activeId = clean(cfg.config?.model_provider);
    const profile = activeId && isObject(cfg.config?.model_providers)
      ? cfg.config.model_providers[activeId]
      : null;
    return resolveCustom({
      profile,
      providerId: activeId || 'custom',
      explicitBaseUrl,
      settings,
      env,
      source: 'settings:baseUrl',
    });
  }

  const cfg = readCodexConfig(env);
  if (cfg.error) return failed(cfg.error);
  const config = cfg.config || {};
  const activeId = clean(config.model_provider) || 'openai';

  if (activeId !== 'openai') {
    const profile = isObject(config.model_providers) ? config.model_providers[activeId] : null;
    if (!isObject(profile)) {
      return failed(
        `Codex 配置中的 model_provider = ${JSON.stringify(activeId)}，但在 model_providers 里找不到它的定义。请修正 ${cfg.path}，或设置 CODEX_FP_PROVIDER=chatgpt 强制使用 ChatGPT 登录。`,
      );
    }
    if (!profile.base_url && (!isObject(profile.http_headers) && profile.requires_openai_auth !== true)) {
      return failed(
        `Codex 自定义提供方 ${JSON.stringify(activeId)} 没有 base_url。请在 ${cfg.path} 的 model_providers.${activeId} 下补充 base_url，或把 model_provider 改回 openai。`,
      );
    }
    return resolveCustom({
      profile,
      providerId: activeId,
      explicitBaseUrl: '',
      settings,
      env,
      source: `codex-config:${cfg.path}`,
    });
  }

  // Built-in openai provider. Follow the same login precedence Codex uses:
  // ChatGPT OAuth tokens first, then auth.json OPENAI_API_KEY, then env key.
  const snapshot = authSnapshot(authFile);
  if (snapshot.hasTokens) {
    return oauthConnection({
      authFile,
      baseUrl: CHATGPT_CODEX_BASE_URL,
      label: 'ChatGPT 登录',
      source: 'codex-auth.json',
      provider: 'openai',
    });
  }
  const authKey = snapshot.apiKey;
  if (authKey) {
    return customConnection({
      baseUrl: OPENAI_API_BASE_URL,
      apiKey: authKey,
      label: 'OpenAI API',
      source: 'auth.json:OPENAI_API_KEY',
      provider: 'openai',
    });
  }
  const envKey = clean(env.OPENAI_API_KEY);
  if (envKey) {
    return customConnection({
      baseUrl: OPENAI_API_BASE_URL,
      apiKey: envKey,
      label: 'OpenAI API',
      source: 'env OPENAI_API_KEY',
      provider: 'openai',
    });
  }
  const hint = snapshot.error ? `（${snapshot.error}）` : '';
  return failed(
    `没有找到可用的 Codex 登录或 API key${hint}。请先打开 Codex 并登录 ChatGPT（登录文件：${authFile}），或设置 OPENAI_API_KEY。`,
  );
}

/** A redacted description safe to show in logs or diagnostics. */
export function describeConnection(connection) {
  if (!connection) return '（无连接）';
  if (!connection.ok) return `未解析：${connection.error || '未知错误'}`;
  const bits = [connection.label, connection.kind, connection.baseUrl];
  if (connection.source) bits.push(`来源 ${connection.source}`);
  return bits.join(' · ');
}
