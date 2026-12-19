import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';
export const OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const REFRESH_AHEAD_MS = 5 * 60_000;

export function codexHome(env = process.env) {
  return path.resolve(env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

export function defaultAuthFile(env = process.env) {
  if (env.CODEX_FP_AUTH_FILE) return path.resolve(env.CODEX_FP_AUTH_FILE);
  return path.join(codexHome(env), 'auth.json');
}

export function decodeJwtPayload(token) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function jwtExpiryMs(token) {
  const payload = decodeJwtPayload(token);
  return payload && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
}

/**
 * Read Codex's auth.json without ever returning or logging the token values
 * as part of an error message. This is the same file Codex itself reads for
 * its ChatGPT (OAuth) login.
 */
export function authSnapshot(authFile, now = Date.now()) {
  const snapshot = {
    path: authFile,
    exists: false,
    data: null,
    error: null,
    authMode: '',
    accessToken: '',
    refreshToken: '',
    idToken: '',
    accountId: '',
    expiryMs: null,
    expiresAt: null,
    expiringSoon: true,
    hasTokens: false,
    apiKey: '',
    plan: null,
    email: '',
  };

  let text;
  try {
    text = fs.readFileSync(authFile, 'utf8');
    snapshot.exists = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      snapshot.error = `无法读取 Codex 登录文件：${err?.message || String(err)}`;
    }
    return snapshot;
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    snapshot.error = 'Codex 登录文件 auth.json 不是合法 JSON';
    return snapshot;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    snapshot.error = 'Codex 登录文件 auth.json 格式不正确';
    return snapshot;
  }
  snapshot.data = data;

  const tokens = data.tokens && typeof data.tokens === 'object' ? data.tokens : {};
  const access = String(tokens.access_token || '').trim();
  const refresh = String(tokens.refresh_token || '').trim();
  const claims = decodeJwtPayload(access) || {};
  const authClaims = claims['https://api.openai.com/auth'] || {};

  snapshot.authMode = String(data.auth_mode || '').trim().toLowerCase();
  snapshot.accessToken = access;
  snapshot.refreshToken = refresh;
  snapshot.idToken = String(tokens.id_token || '').trim();
  snapshot.accountId = String(
    tokens.account_id
    || authClaims.chatgpt_account_id
    || claims.chatgpt_account_id
    || '',
  ).trim();
  const numericExpiry = Number(tokens.expires_at);
  snapshot.expiryMs = jwtExpiryMs(access)
    || (Number.isFinite(numericExpiry) && numericExpiry > 0 ? numericExpiry * 1000 : null);
  snapshot.expiresAt = snapshot.expiryMs ? new Date(snapshot.expiryMs).toISOString() : null;
  snapshot.expiringSoon = !access || snapshot.expiryMs == null || snapshot.expiryMs <= now + REFRESH_AHEAD_MS;
  snapshot.hasTokens = Boolean(access || refresh);
  snapshot.apiKey = String(data.OPENAI_API_KEY || '').trim();
  snapshot.plan = authClaims.chatgpt_plan_type || claims.plan_type || null;
  snapshot.email = String(authClaims.email || claims.email || '');
  return snapshot;
}

export function writeAuthFile(authFile, data) {
  const dir = path.dirname(authFile);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.auth.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, authFile);
    try {
      fs.chmodSync(authFile, 0o600);
    } catch {
      // Windows ignores POSIX modes; best effort only.
    }
  } catch (err) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {}
    throw err;
  }
}

function accessResult(snapshot, refreshed = false) {
  return {
    accessToken: snapshot.accessToken,
    accountId: snapshot.accountId,
    expiryMs: snapshot.expiryMs,
    plan: snapshot.plan,
    refreshed,
  };
}

/**
 * ChatGPT OAuth session backed by Codex's auth.json.
 *
 * We only ever write the rotated tokens back to that file. No token is written
 * to plugin state or logs.
 */
export class CodexAuth {
  constructor({ authFile = defaultAuthFile(), now = Date.now } = {}) {
    this.authFile = authFile;
    this.now = now;
    this._pending = null;
  }

  snapshot() {
    return authSnapshot(this.authFile, this.now());
  }

  isFresh(snapshot) {
    return Boolean(snapshot.accessToken)
      && (snapshot.expiryMs == null || snapshot.expiryMs > this.now() + REFRESH_AHEAD_MS);
  }

  /**
   * Return a usable access token. Refresh proactively when it expires within
   * five minutes, or after a 401 when called with force+usedAccessToken.
   */
  async getAccessToken({ force = false, usedAccessToken = null, fetchImpl = null } = {}) {
    // A concurrent call in this process may already be refreshing. Wait for it
    // instead of rotating the same refresh token twice.
    if (this._pending) {
      try {
        await this._pending;
      } catch {
        // Re-read below; if the file still has no fresh token we try ourselves.
      }
    }

    let snapshot = this.snapshot();
    const fresh = this.isFresh(snapshot);
    const tokenChangedSinceUse = Boolean(usedAccessToken) && snapshot.accessToken !== usedAccessToken;
    if (fresh && (!force || tokenChangedSinceUse)) {
      return accessResult(snapshot, false);
    }

    if (!snapshot.refreshToken) {
      if (snapshot.accessToken && fresh) return accessResult(snapshot, false);
      const detail = snapshot.error ? `（${snapshot.error}）` : '';
      throw new Error(`Codex 的 ChatGPT 登录凭据缺失或已过期${detail}；请打开 Codex 重新登录后再试。`);
    }

    const pending = this._refresh(snapshot, fetchImpl);
    this._pending = pending;
    try {
      return await pending;
    } finally {
      if (this._pending === pending) this._pending = null;
    }
  }

  async _refresh(snapshot, fetchImpl = null) {
    const fetchFn = fetchImpl || globalThis.fetch;
    const refreshToken = snapshot.refreshToken;
    if (!refreshToken) throw new Error('Codex 登录凭据缺少 refresh_token；请打开 Codex 重新登录。');

    let response;
    try {
      response = await fetchFn(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          client_id: OAUTH_CLIENT_ID,
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new Error(`刷新 Codex 登录凭据失败：${err?.message || String(err)}。请检查网络/代理，或重新登录 Codex。`);
    }

    const text = await response.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {}

    if (!response.ok || !data?.access_token) {
      const detail = data?.error?.message
        || data?.error_description
        || data?.error
        || text.slice(0, 200)
        || '无错误信息';
      throw new Error(`刷新 Codex 登录凭据失败（HTTP ${response.status}）：${String(detail).slice(0, 300)}。请打开 Codex 重新登录后再试。`);
    }

    let latest = snapshot.data || {};
    try {
      const reread = authSnapshot(this.authFile, this.now()).data;
      if (reread && typeof reread === 'object') latest = reread;
    } catch {}

    const oldTokens = latest.tokens && typeof latest.tokens === 'object'
      ? latest.tokens
      : (snapshot.data?.tokens || {});
    const newAccess = String(data.access_token || '');
    const claims = decodeJwtPayload(newAccess) || {};
    const authClaims = claims['https://api.openai.com/auth'] || {};
    const accountId = String(
      authClaims.chatgpt_account_id
      || claims.chatgpt_account_id
      || oldTokens.account_id
      || snapshot.accountId
      || '',
    );
    const updated = {
      ...latest,
      tokens: {
        ...oldTokens,
        access_token: newAccess,
        refresh_token: String(data.refresh_token || refreshToken),
        id_token: String(data.id_token || oldTokens.id_token || snapshot.idToken || ''),
        account_id: accountId,
      },
      last_refresh: new Date(this.now()).toISOString(),
    };

    writeAuthFile(this.authFile, updated);
    const freshSnapshot = this.snapshot();
    return accessResult(freshSnapshot, true);
  }
}
