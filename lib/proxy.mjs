import { execFileSync } from 'node:child_process';
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';

export function parseProxyServer(raw) {
  if (!raw) return null;
  let value = String(raw).trim();
  if (!value) return null;
  // WinINET's ProxyServer can be a per-protocol list:
  //   http=host:port;https=host:port
  if (value.includes('=')) {
    const map = {};
    for (const part of value.split(';')) {
      const at = part.indexOf('=');
      if (at > 0) map[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).trim();
    }
    value = map.https || map.http || Object.values(map)[0] || '';
  }
  if (!value) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `http://${value}`;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

/** Read the per-user Windows proxy setting (read-only). */
export function readWindowsSystemProxy() {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
    );
    let enabled = false;
    let server = '';
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i);
      if (m) enabled = Number(m[1]) !== 0;
      const s = line.match(/^\s*ProxyServer\s+REG_SZ\s+(.+?)\s*$/i);
      if (s) server = s[1].trim();
    }
    return enabled ? parseProxyServer(server) : null;
  } catch {
    return null;
  }
}

/** Best-effort macOS system proxy reader. Linux users should use proxy env vars. */
export function readMacSystemProxy() {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 5000 });
    const get = (key) => {
      const m = out.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm'));
      return m ? m[1].trim() : '';
    };
    if (get('HTTPSEnable') === '1') return parseProxyServer(`http://${get('HTTPSProxy')}:${get('HTTPSPort')}`);
    if (get('HTTPEnable') === '1') return parseProxyServer(`http://${get('HTTPProxy')}:${get('HTTPPort')}`);
    return null;
  } catch {
    return null;
  }
}

export function envProxy(env = process.env) {
  const raw = env.HTTPS_PROXY || env.https_proxy
    || env.HTTP_PROXY || env.http_proxy
    || env.ALL_PROXY || env.all_proxy || '';
  return parseProxyServer(raw);
}

export function maskProxyUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString().replace(/\/$/, '');
  } catch {
    return String(url);
  }
}

/**
 * Resolve the proxy setting: auto follows env then the OS setting; direct
 * disables proxy; anything else is an explicit proxy URL.
 */
export function resolveProxy(setting = 'auto', env = process.env) {
  const value = String(setting ?? 'auto').trim();
  if (!value || value === 'direct' || value === 'none' || value === 'off') {
    return { url: null, source: 'direct' };
  }
  if (value === 'auto') {
    const envUrl = envProxy(env);
    if (envUrl) return { url: envUrl, source: 'env' };
    const windows = readWindowsSystemProxy();
    if (windows) return { url: windows, source: 'windows-system' };
    const mac = readMacSystemProxy();
    if (mac) return { url: mac, source: 'macos-system' };
    return { url: null, source: 'direct' };
  }
  const url = parseProxyServer(value);
  if (!url) throw new Error(`代理配置不合法（仅支持 http:// 或 https:// 代理）：${value}`);
  return { url, source: 'config' };
}

/**
 * Build the fetch used by a fingerprint round. Without a proxy we deliberately
 * defer to the current globalThis.fetch so tests can inject a fake transport.
 * With a proxy we use undici's ProxyAgent.
 */
export function createTransport({ proxySetting = 'auto', env = process.env } = {}) {
  const nativeFetch = globalThis.fetch;
  if (typeof nativeFetch !== 'function') {
    return { error: '当前 Node.js 没有全局 fetch（需要 Node.js ≥ 22）', close: async () => {} };
  }
  let proxy;
  try {
    proxy = resolveProxy(proxySetting, env);
  } catch (err) {
    return { error: err?.message || String(err), close: async () => {} };
  }

  if (!proxy.url) {
    return {
      url: null,
      source: proxy.source,
      fetch: (url, init) => nativeFetch.call(globalThis, url, init),
      close: async () => {},
    };
  }

  let dispatcher;
  try {
    dispatcher = new ProxyAgent(proxy.url);
  } catch (err) {
    return { error: `无法创建代理连接：${err?.message || String(err)}`, close: async () => {} };
  }
  return {
    url: proxy.url,
    source: proxy.source,
    fetch: (url, init = {}) => undiciFetch(url, { ...init, dispatcher }),
    close: async () => {
      try {
        await dispatcher.close();
      } catch {}
    },
  };
}

// Kept as a named re-export for advanced users/tests that want a direct
// undici dispatcher without going through createTransport.
export { Agent, ProxyAgent, undiciFetch };
