import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DEFAULT_DATA_URLS, loadDetector } from 'lmfpd-sdk';

export const DATA_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
// lmfpd-sdk's ttl is in seconds. Passing a long TTL disables its fire-and-forget
// background refresh, which a hook process could kill via process.exit(). This
// module performs the refresh itself, awaits it, and swaps the cache atomically.
export const SDK_CACHE_TTL_SECONDS = 10 * 365 * 24 * 60 * 60;
// Passing an empty source list tells lmfpd-sdk to read only the cache. If the
// cache is missing or corrupt, the SDK fails immediately instead of fetching.
const LOCAL_ONLY_SOURCES = Object.freeze([]);

function validTimestamp(value) {
  return Number.isFinite(Date.parse(String(value || '')));
}

export function isNewerBuiltAt(freshBuiltAt, currentBuiltAt) {
  if (!validTimestamp(freshBuiltAt)) return false;
  if (!validTimestamp(currentBuiltAt)) return true;
  return Date.parse(String(freshBuiltAt)) > Date.parse(String(currentBuiltAt));
}

export function lastCheckPath(cache) {
  return `${cache}.last-check`;
}

async function touch(file, now) {
  const when = new Date(now);
  try {
    await fs.utimes(file, when, when);
  } catch {
    try {
      await fs.writeFile(file, '');
      await fs.utimes(file, when, when);
    } catch {
      // A read-only cache directory must not break detection.
    }
  }
}

function loadLocalOnly(load, cache) {
  return load({
    source: LOCAL_ONLY_SOURCES,
    cache,
    ttl: SDK_CACHE_TTL_SECONDS,
  });
}

/**
 * Verify the detector bytes in a cache written by lmfpd-sdk against the
 * sha256 recorded in the same bundle. The SDK checks schema and bank/detector
 * compatibility; this adds the content checksum before a cache can replace
 * the last known-good snapshot.
 */
export async function verifyCacheIntegrity(file) {
  const bytes = await fs.readFile(file);
  if (bytes.length < 5) throw new Error('invalid reference cache');
  const length = bytes.readUInt32LE(0);
  if (length <= 0 || 4 + length >= bytes.length) throw new Error('invalid reference cache');
  const bundle = JSON.parse(bytes.subarray(4, 4 + length).toString('utf8'));
  const expected = String(bundle?.files?.['shared_detector.bin']?.sha256 || '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('reference cache checksum is missing');
  const actual = createHash('sha256').update(bytes.subarray(4 + length)).digest('hex');
  if (actual !== expected) throw new Error('reference cache checksum mismatch');
  return bundle;
}

/**
 * Load the reference bank. By default this only reads the local cache and never
 * contacts a data source. When enabled, the first detection after opting in—and
 * the first detection after each 24-hour interval—downloads the current public
 * Dubias snapshot into staging, verifies it, and replaces the cache only when
 * the upstream builtAt is strictly newer. A failed check keeps the previous
 * cache and records the attempt so it is retried after the next interval.
 */
export async function loadDetectorWithAutoUpdate({
  cache,
  enabled = false,
  now = Date.now(),
  refreshIntervalMs = DATA_REFRESH_INTERVAL_MS,
  load = loadDetector,
  sources = DEFAULT_DATA_URLS,
} = {}) {
  if (!cache) throw new Error('cache path is required');
  if (!enabled) return loadLocalOnly(load, cache);

  let current = null;
  try {
    current = await loadLocalOnly(load, cache);
  } catch {
    // With auto-update enabled, a missing or unreadable cache can still be
    // replaced by a verified download.
  }

  const stamp = lastCheckPath(cache);
  if (current) {
    const info = await fs.stat(stamp).catch(() => null);
    const age = info ? now - info.mtimeMs : 0;
    // No stamp means the user has not checked since opting in (or since a
    // reinstall), so check on this detection. Future mtimes count as fresh.
    if (info && age < refreshIntervalMs) return current;
  }

  const staging = `${cache}.update-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
  try {
    const fresh = await load({
      source: sources,
      cache: staging,
      ttl: SDK_CACHE_TTL_SECONDS,
    });
    await verifyCacheIntegrity(staging);

    // Another process may have completed an update while this one was
    // downloading. Re-read the live cache before swapping so an older mirror
    // response cannot overwrite a newer snapshot written in the meantime.
    let latest = current;
    try {
      latest = await loadLocalOnly(load, cache);
    } catch {
      // No current cache yet (first install or recovered corrupt cache).
    }
    if (latest && !isNewerBuiltAt(fresh?.builtAt, latest?.builtAt)) {
      await touch(stamp, now);
      return latest;
    }

    await fs.mkdir(path.dirname(cache), { recursive: true });
    await fs.rename(staging, cache);
    await touch(stamp, now);
    return fresh;
  } catch (err) {
    if (!current) throw err;
    // Keep the last working snapshot and postpone the next attempt by one
    // interval so an offline/blocked data host cannot delay every prompt.
    await touch(stamp, now);
    return current;
  } finally {
    await fs.rm(staging, { force: true }).catch(() => {});
  }
}