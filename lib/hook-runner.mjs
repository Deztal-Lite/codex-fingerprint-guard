import {
  formatHealthy,
  formatInconclusive,
  formatMismatch,
  formatOverrideNotice,
  isContinueWord,
  normalizeModel,
  runFingerprint,
  sanitizeForLog,
} from './core.mjs';
import { resolveConnection } from './provider.mjs';
import { patchState, readSettings, readState } from './state.mjs';

function blockedOutput(check, settings) {
  const message = formatMismatch(check, settings);
  return { decision: 'block', reason: message, systemMessage: message };
}

function shouldSkipModel(model, settings) {
  if (!Array.isArray(settings.models) || !settings.models.length) return false;
  if (!model) return false;
  return !settings.models.some((candidate) => normalizeModel(candidate) === model);
}

/**
 * UserPromptSubmit hook entry point.
 *
 * Returns either:
 *   - {}                                             allow silently
 *   - { systemMessage: '...' }                       allow and show a notice
 *   - { decision: 'block', reason: '...' }           hold the prompt
 *
 * This function is deliberately fail-open for infrastructure errors and
 * inconclusive fingerprint results: only a confident scored mismatch (and
 * mode=block) can hold a prompt.
 */
export async function handleUserPromptSubmit(input, options = {}) {
  const env = options.env || process.env;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const settings = readSettings(env);

  if (!settings.enabled) return {};
  if (input?.hook_event_name && input.hook_event_name !== 'UserPromptSubmit') return {};

  const prompt = String(input?.prompt ?? '').trim();
  if (!prompt) return {};

  const sessionId = String(input?.session_id || input?.sessionId || 'default').trim() || 'default';
  let state = readState(sessionId, env) || { lastCheck: null, approvedAtMs: null };
  const last = state.lastCheck || null;

  // "继续" only unlocks the current prompt. A previous approval must never
  // suppress the next check: a session can be re-routed between turns.
  const approvedThisCheck = Boolean(state.approvedAtMs) && Boolean(last)
    && state.approvedFromCheck?.checkedAt === last.checkedAt;

  // A lone "继续" after a fingerprint block unlocks only that prompt.
  if (last && last.status === 'mismatch' && settings.mode === 'block' && isContinueWord(prompt, settings)) {
    try {
      state = patchState(sessionId, {
        approvedAtMs: now,
        approvedFromCheck: {
          checkedAt: last.checkedAt,
          prediction: last.prediction,
          probability: last.probability,
          expectedModel: last.expectedModel,
        },
      }, env);
    } catch {
      // An unwritable state file should never block the user's prompt.
    }
    return { systemMessage: formatOverrideNotice(last) };
  }

  const ttlMs = settings.ttlMinutes * 60_000;
  const retryMs = settings.retrySeconds * 1000;
  if (last && Number.isFinite(last.checkedAtMs) && !approvedThisCheck) {
    const age = now - last.checkedAtMs;
    const due = last.status === 'healthy' || last.status === 'mismatch'
      ? age >= ttlMs
      : age >= retryMs;
    if (!due) {
      if (last.status === 'mismatch' && settings.mode === 'block') return blockedOutput(last, settings);
      // Healthy checks and temporary inconclusive/error results are allowed
      // silently until the next check is due.
      return {};
    }
  }

  const model = normalizeModel(input?.model) || settings.models[0] || 'gpt-6.3-astra';
  if (shouldSkipModel(model, settings)) return {};

  let connection;
  try {
    connection = options.connection || resolveConnection({ settings, env });
  } catch (err) {
    connection = {
      ok: false,
      error: sanitizeForLog(err?.message || String(err)).slice(0, 400),
      label: '',
      apiKey: '',
    };
  }

  let check;
  try {
    check = await runFingerprint({
      connection,
      proxySetting: settings.proxy,
      env,
      model,
      effort: settings.effort,
      count: settings.count,
      parallel: settings.parallel,
      timeoutSeconds: settings.timeoutSeconds,
      sessionId,
      detector: options.detector || null,
      now,
    });
  } catch (err) {
    check = {
      expectedModel: model,
      status: 'error',
      checkedAt: new Date(now).toISOString(),
      checkedAtMs: now,
      durationMs: 0,
      error: sanitizeForLog(err?.message || String(err), connection.apiKey).slice(0, 400),
      samples: [],
      topCandidates: [],
      validSamples: 0,
      totalSamples: 0,
    };
  }

  try {
    state = patchState(sessionId, { lastCheck: check, approvedAtMs: null, approvedFromCheck: null }, env);
  } catch {
    // Detection still works for this turn if state cannot be persisted.
  }

  if (check.status === 'healthy') {
    return { systemMessage: formatHealthy(check) };
  }
  if (check.status === 'mismatch') {
    if (settings.mode === 'warn') return { systemMessage: formatMismatch(check, settings) };
    return blockedOutput(check, settings);
  }
  return { systemMessage: formatInconclusive(check) };
}

export function handleHookInput(input, options = {}) {
  return handleUserPromptSubmit(input, options);
}
