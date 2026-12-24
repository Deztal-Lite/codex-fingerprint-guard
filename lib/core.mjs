import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadDetector } from 'lmfpd-sdk';
import { loadDetectorWithAutoUpdate } from './data-update.mjs';
import { readSettings } from './state.mjs';
import { createTransport } from './proxy.mjs';
import { describeConnection } from './provider.mjs';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PLUGIN_VERSION = '1.0.0';

const DATA_CACHE = path.join(PLUGIN_ROOT, 'data', 'lmfpd-data.bin');
const CODEX_USER_AGENT = 'codex_cli_rs/0.178.0-alpha.5 (Windows 11; x86_64)';

let detectorPromise = null;

export function dataCachePath(env = process.env) {
  return env.CODEX_FP_DATA_CACHE || DATA_CACHE;
}

/**
 * Load the Dubias reference bank. The bundled snapshot is the offline default.
 * When auto-update is enabled, the first detection after opting in—and the
 * first detection after each 24-hour interval—checks the public lm.ikale.io
 * data (with the SDK's CDN mirror fallback) and atomically replaces the cache
 * only when the upstream snapshot is newer.
 */
export async function getDetector(options = {}) {
  if (options.cache || options.source) return loadDetector(options);
  if (!detectorPromise) {
    const settings = readSettings(process.env);
    detectorPromise = loadDetectorWithAutoUpdate({
      cache: dataCachePath(),
      enabled: settings.autoUpdateData,
    }).catch((err) => {
      detectorPromise = null;
      throw err;
    });
  }
  return detectorPromise;
}

export function normalizeModel(value) {
  return String(value || '').trim().replace(/^.*\//, '');
}

function redact(text, secrets) {
  let out = String(text || '');
  for (const secret of secrets) {
    if (secret && secret.length >= 8) out = out.split(secret).join('[redacted]');
  }
  return out;
}

function summariseSamples(samples) {
  return (samples || []).map((s) => ({
    state: s.state || 'unknown',
    count: Number.isFinite(s.count) ? s.count : 0,
    expectedCount: Number.isFinite(s.expected_count) ? s.expected_count : null,
    firstByteMs: Number.isFinite(s.first_byte_ms) ? s.first_byte_ms : null,
    error: s.error ? String(s.error).slice(0, 300) : null,
  }));
}

function pct(value) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—';
}

/**
 * Turn a raw Dubias DetectResult into the small, safe-to-persist result we
 * keep in state. Never include prompt text or raw model output.
 */
export function classifyDetection(detection, expectedModel) {
  const analysis = detection?.analysis || null;
  const samples = summariseSamples(detection?.samples);
  const validSamples = Number.isFinite(analysis?.used_outputs)
    ? analysis.used_outputs
    : samples.filter((s) => s.state === 'complete' || s.state === 'truncated').length;
  const base = {
    expectedModel,
    status: 'inconclusive',
    decision: analysis?.decision || null,
    prediction: analysis?.prediction || null,
    predictionName: analysis?.prediction_name || null,
    probability: Number.isFinite(analysis?.probability) ? analysis.probability : null,
    expectedProbability: null,
    topCandidates: [],
    validSamples,
    totalSamples: samples.length,
    samples,
    error: detection?.error ? String(detection.error).slice(0, 500) : null,
    evidenceReason: analysis?.evidence?.reason ? String(analysis.evidence.reason).slice(0, 500) : null,
  };

  if (!analysis) {
    return { ...base, status: 'error', error: base.error || '没有返回可用的指纹分析结果' };
  }

  const results = Array.isArray(analysis.results) ? analysis.results : [];
  base.topCandidates = results.slice(0, 5).map((r) => ({
    model: r.model,
    name: r.display_name || r.model,
    probability: Number.isFinite(r.probability) ? r.probability : null,
    score: Number.isFinite(r.score) ? r.score : null,
  }));
  const expectedRow = results.find((r) => r.model === expectedModel);
  base.expectedProbability = Number.isFinite(expectedRow?.probability) ? expectedRow.probability : null;

  if (analysis.decision === 'scored') {
    if (analysis.prediction === expectedModel) {
      return { ...base, status: 'healthy' };
    }
    const topProbability = Number.isFinite(analysis.probability)
      ? analysis.probability
      : Number.isFinite(results[0]?.probability) ? results[0].probability : 0;
    const clearlyOther = topProbability >= 0.6
      || (base.expectedProbability !== null && base.expectedProbability < 0.1);
    return { ...base, status: clearlyOther ? 'mismatch' : 'inconclusive' };
  }

  // One or two valid replies, or output that does not look like a model reply.
  // Keep the ranking for display, but never treat it as a confident verdict.
  base.hintExpected = analysis.prediction === expectedModel;
  return base;
}

function pinnedSessionKey(sessionId) {
  if (!sessionId) return '';
  return `codex-fp-${createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 24)}`;
}

function addInclude(include, value) {
  if (Array.isArray(include)) return include.includes(value) ? include : [...include, value];
  return [value];
}

/**
 * lmfpd-sdk uses the global fetch and does not expose auth headers, a proxy
 * dispatcher, or prompt_cache_key. This wrapper supplies all three for the
 * duration of a single round:
 *
 *  - all samples share a prompt_cache_key so a pooled proxy cannot split the
 *    three fingerprint replies across different upstream accounts;
 *  - Codex ChatGPT OAuth requests get the headers/body the Codex backend needs;
 *  - a 401 triggers one forced token refresh and a retry;
 *  - custom provider headers from Codex config are applied.
 */
async function detectWithConnection(detector, config, {
  connection,
  sessionId,
  signal,
  transport,
  getAccessToken,
  secrets,
}) {
  const key = pinnedSessionKey(sessionId);
  const originalFetch = globalThis.fetch;
  let currentToken = connection.kind === 'codex-oauth' ? config.apiKey : '';
  let refreshed = false;

  globalThis.fetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input?.url || '';
    let nextInit = { ...init };

    if (nextInit.body && typeof nextInit.body === 'string') {
      try {
        const parsed = JSON.parse(nextInit.body);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (key) parsed.prompt_cache_key = key;
          if (connection.kind === 'codex-oauth' && /\/responses(?:\?|$)/.test(rawUrl)) {
            parsed.store = false;
            parsed.stream = true;
            parsed.include = addInclude(parsed.include, 'reasoning.encrypted_content');
            if (parsed.reasoning && typeof parsed.reasoning === 'object') {
              const summary = parsed.reasoning.summary || 'auto';
              parsed.reasoning = { ...parsed.reasoning, summary };
            }
          }
          nextInit.body = JSON.stringify(parsed);
        }
      } catch {
        // Not a JSON request body: pass it through untouched.
      }
    }

    const headers = new Headers(nextInit.headers || {});
    for (const [name, value] of Object.entries(connection.headers || {})) {
      headers.set(name, value);
    }
    if (connection.kind === 'codex-oauth') {
      headers.set('authorization', `Bearer ${currentToken}`);
      if (connection.accountId) headers.set('chatgpt-account-id', connection.accountId);
      headers.set('originator', 'codex_cli_rs');
      headers.set('user-agent', CODEX_USER_AGENT);
      headers.set('openai-beta', 'responses=experimental');
      if (key) {
        headers.set('session_id', key);
        headers.set('conversation_id', key);
      }
    }
    nextInit.headers = headers;

    let response = await transport.fetch(input, nextInit);
    if (connection.kind === 'codex-oauth' && response.status === 401 && !refreshed) {
      refreshed = true;
      try {
        await response.body?.cancel?.();
      } catch {}
      try {
        const token = await getAccessToken({
          force: true,
          usedAccessToken: currentToken,
          fetchImpl: transport.fetch,
        });
        currentToken = token.accessToken;
        secrets.push(token.accessToken);
      } catch (err) {
        return new Response(JSON.stringify({ error: { message: String(err?.message || err) } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      headers.set('authorization', `Bearer ${currentToken}`);
      response = await transport.fetch(input, nextInit);
    }
    // The ChatGPT Codex backend streams valid SSE but does not always attach a
    // Content-Type header. lmfpd-sdk chooses SSE vs JSON from that header, so
    // restore the missing declaration for successful OAuth responses.
    if (connection.kind === 'codex-oauth' && response.ok) {
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (!contentType.includes('text/event-stream') && !contentType.includes('application/json')) {
        const patched = new Headers(response.headers);
        patched.set('content-type', 'text/event-stream');
        response = new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: patched,
        });
      }
    }
    return response;
  };

  try {
    return await detector.detect(config, { signal });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function baseErrorResult(expectedModel, checkedAt, startedAt, error, extra = {}) {
  return {
    expectedModel,
    status: 'error',
    checkedAt,
    durationMs: Math.max(0, Date.now() - startedAt),
    error,
    samples: [],
    topCandidates: [],
    validSamples: 0,
    totalSamples: 0,
    ...extra,
  };
}

/**
 * Run one live fingerprint round against the resolved upstream connection.
 * `detector` and `transport` are injectable for tests.
 */
export async function runFingerprint({
  connection,
  proxySetting = 'auto',
  env = process.env,
  model,
  effort = 'low',
  count = 3,
  parallel = 3,
  timeoutSeconds = 240,
  sessionId = '',
  detector,
  transport: suppliedTransport,
  deadlineMs = 0,
  now = Date.now(),
}) {
  const startedAt = Date.now();
  const expectedModel = normalizeModel(model);
  const checkedAt = new Date(now).toISOString();

  if (!connection || !connection.ok || !connection.baseUrl) {
    const why = connection?.error
      || '没有解析到可用的模型连接；请检查 Codex 登录 / config.toml，或设置 settings.json 的 provider/baseUrl';
    return baseErrorResult(expectedModel, checkedAt, startedAt, why, { via: connection?.label || '' });
  }

  let d = detector;
  if (!d) {
    try {
      d = await getDetector();
    } catch (err) {
      return baseErrorResult(
        expectedModel,
        checkedAt,
        startedAt,
        `指纹参考库加载失败：${err?.message || String(err)}`,
        { via: connection.label },
      );
    }
  }

  let transport = suppliedTransport;
  if (!transport) {
    transport = createTransport({ proxySetting, env });
    if (transport.error) {
      return baseErrorResult(expectedModel, checkedAt, startedAt, `代理设置错误：${transport.error}`, { via: connection.label });
    }
  }

  const secrets = [connection.apiKey].filter(Boolean);
  let accessToken = '';
  try {
    if (connection.kind === 'codex-oauth') {
      try {
        const token = await connection.auth.getAccessToken({ fetchImpl: transport.fetch });
        accessToken = token.accessToken;
        secrets.push(accessToken);
      } catch (err) {
        return baseErrorResult(
          expectedModel,
          checkedAt,
          startedAt,
          redact(err?.message || String(err), secrets),
          { via: connection.label },
        );
      }
    }

    const controller = new AbortController();
    let timer = null;
    if (deadlineMs > 0) {
      timer = setTimeout(() => controller.abort(), Math.max(1000, deadlineMs));
    }

    const config = {
      baseUrl: connection.baseUrl,
      apiKey: accessToken || connection.apiKey,
      model: expectedModel,
      api: 'responses',
      effort,
      count,
      parallel: Math.min(parallel, count),
      timeout: timeoutSeconds,
      strict: false,
      stream: true,
    };

    let detection;
    try {
      detection = await detectWithConnection(d, config, {
        connection,
        sessionId,
        signal: controller.signal,
        transport,
        secrets,
        getAccessToken: (opts) => connection.auth.getAccessToken(opts),
      });
    } catch (err) {
      return baseErrorResult(
        expectedModel,
        checkedAt,
        startedAt,
        redact(err?.message || String(err), secrets).slice(0, 500),
        { via: connection.label },
      );
    } finally {
      if (timer) clearTimeout(timer);
    }

    let result = classifyDetection(detection, expectedModel);
    if (result.error) result.error = redact(result.error, secrets);
    for (const s of result.samples || []) {
      if (s.error) s.error = redact(s.error, secrets);
    }
    return {
      ...result,
      checkedAt,
      checkedAtMs: now,
      durationMs: Date.now() - startedAt,
      builtAt: d.builtAt || null,
      effort,
      via: connection.label,
      connectionKind: connection.kind,
    };
  } finally {
    try {
      await transport.close?.();
    } catch {}
  }
}

export function formatPercent(value) {
  return pct(value);
}

export function formatTopCandidates(check, limit = 4) {
  const rows = (check.topCandidates || []).slice(0, limit);
  if (!rows.length) return '';
  return rows
    .map((r, i) => `${i + 1}. ${r.model}${r.name && r.name !== r.model ? ` (${r.name})` : ''}${r.probability != null ? ` — ${pct(r.probability)}` : ''}`)
    .join('\n');
}

export function formatHealthy(check) {
  const prob = check.probability != null ? `，Top-1 概率 ${pct(check.probability)}` : '';
  const suffix = check.decision === 'partial' ? '（样本未达 3 个，排序仅作参考）' : '';
  const via = check.via ? `；入口 ${check.via}` : '';
  return `🧬 模型指纹通过：${check.expectedModel}${prob}${via}；有效样本 ${check.validSamples}/${check.totalSamples}；用时 ${(check.durationMs / 1000).toFixed(1)}s。${suffix}\n（Dubias 封闭集统计指纹，仅供参考，不是官方身份证明。）`;
}

export function formatInconclusive(check) {
  if (check.status === 'error') {
    return `🧬 模型指纹检测未完成，已放行（不拦截）：${check.error || '未知错误'}\n（这是 fail-open：检测故障不会阻止你的对话。）`;
  }
  const top = (check.topCandidates || [])[0];
  const bits = [`有效样本 ${check.validSamples}/${check.totalSamples}`];
  if (top) bits.push(`当前排序 Top-1 ${top.model}${top.probability != null ? ` ${pct(top.probability)}` : ''}`);
  if (check.hintExpected) bits.push('排序指向期望模型');
  return `🧬 模型指纹未定，已放行（不拦截）：${bits.join('；')}。\n（样本不足 3 个或结果未达置信条件；不会据此拦截。）`;
}

export function formatMismatch(check, settings = {}) {
  const top = (check.topCandidates || [])[0];
  const warn = settings.mode === 'warn';
  const lines = [];
  lines.push(warn
    ? `🧬 模型指纹异常（仅警告，不拦截）：本轮未通过 ${check.expectedModel} 指纹，消息已照常发送。`
    : `🧬 模型指纹异常：本轮没有通过 ${check.expectedModel} 指纹门禁，已暂停，消息尚未发送给模型。`);
  lines.push(`期望：${check.expectedModel}；最像：${check.prediction || top?.model || '未知'}${top?.name && top.name !== top?.model ? `（${top.name}）` : ''}${check.probability != null ? `，Top-1 概率 ${pct(check.probability)}` : ''}。`);
  const cand = formatTopCandidates(check, 3);
  if (cand) lines.push(`候选：\n${cand}`);
  lines.push(`有效样本：${check.validSamples}/${check.totalSamples}；用时 ${(check.durationMs / 1000).toFixed(1)}s。`);
  lines.push('可能原因：这一条请求被路由到了降智/备用模型池（同一会话也可能中途切换），或指纹参考库尚未覆盖当前版本。');
  lines.push('建议：新开一个会话或换账号重试。若确认要强制继续这一条，请只回复「继续」（仅放行本轮，下一条消息会重新检测）。');
  if (settings.mode === 'warn') {
    lines.push('（当前 mode=warn：只警告、不拦截。把 settings.json 的 mode 改为 block 才拦截；「继续」只在 block 模式下有意义。）');
  } else {
    lines.push('（可在 ~/.codex/codex-fingerprint-guard/settings.json 把 mode 改为 warn 关闭拦截；Dubias 是封闭集统计指纹，不是官方断言。）');
  }
  return lines.join('\n');
}

export function formatOverrideNotice(check) {
  const top = check?.prediction || (check?.topCandidates || [])[0]?.model || '其他候选';
  return `🧬 已按你的要求「继续」放行本条消息（上次指纹：期望 ${check?.expectedModel || 'gpt-6.3-astra'}，最像 ${top}）。仅放行这一条，下一条消息会重新检测。`;
}

export function isContinueWord(prompt, settings = {}) {
  const words = Array.isArray(settings.continueWords) && settings.continueWords.length
    ? settings.continueWords
    : ['继续', '继续吧', '继续执行', 'continue', '/continue', '放行', 'override'];
  const value = String(prompt || '').trim().replace(/[\s。.!！?？~～]+$/g, '').trim().toLowerCase();
  if (!value) return false;
  return words.some((w) => String(w).trim().toLowerCase() === value);
}

export function sanitizeForLog(value, apiKey = '') {
  return redact(value, [apiKey]);
}

export { describeConnection };
