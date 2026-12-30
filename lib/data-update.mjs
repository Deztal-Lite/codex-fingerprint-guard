import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DEFAULT_DATA_URLS, loadDetector } from 'lmfpd-sdk';

export const DATA_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DATA_UPDATE_LOCK_STALE_MS = 10 * 60 * 1000;
// lmfpd-sdk's ttl is in seconds. Passing a long TTL disables its fire-and-forget
// background refresh, which a hook process could kill via process.exit(). This
// module performs the refresh itself, awaits it, and swaps the cache atomically.
export const SDK_CACHE_TTL_SECONDS = 10 * 365 * 24 * 60 * 60;
// Passing an empty source list tells lmfpd-sdk to read only the cache. If the
// cache is missing or corrupt, the SDK fails immediately instead of fetching.
const LOCAL_ONLY_SOURCES = Object.freeze([]);
const TRANSIENT_FS_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);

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

export function updateLockPath(cache) {
  return `${cache}.update.lock`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isStampFresh(stamp, now, refreshIntervalMs) {
  const info = await fs.stat(stamp).catch(() => null);
  return Boolean(info) && (now - info.mtimeMs) < refreshIntervalMs;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

async function readLockMetadata(lockFile) {
  try {
    const raw = await fs.readFile(lockFile, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function isLockStale(lockFile, staleMs) {
  const info = await fs.stat(lockFile).catch(() => null);
  if (!info) return false;
  if (Date.now() - info.mtimeMs >= staleMs) return true;
  const meta = await readLockMetadata(lockFile);
  if (Number.isInteger(meta?.pid) && meta.pid > 0 && meta.pid !== process.pid && !isPidAlive(meta.pid)) {
    return true;
  }
  return false;
}

async function tryReclaimStaleLock(lockFile, staleMs) {
  const reclaimPath = `${lockFile}.reclaim`;
  let handle = null;
  try {
    handle = await fs.open(reclaimPath, 'wx');
  } catch (err) {
    if (err?.code === 'EEXIST') {
      const info = await fs.stat(reclaimPath).catch(() => null);
      if (info && Date.now() - info.mtimeMs >= staleMs) {
        await fs.rm(reclaimPath, { force: true }).catch(() => {});
      }
    }
    return false;
  }
  try {
    await handle.close();
    handle = null;
    if (await isLockStale(lockFile, staleMs)) {
      await fs.rm(lockFile, { force: true }).catch(() => {});
      return true;
    }
    return false;
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(reclaimPath, { force: true }).catch(() => {});
  }
}

async function tryAcquireUpdateLock(lockFile, staleMs) {
  try {
    await fs.mkdir(path.dirname(lockFile), { recursive: true });
  } catch (err) {
    return { acquired: false, error: err };
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const token = randomBytes(12).toString('hex');
    let handle = null;
    try {
      handle = await fs.open(lockFile, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, token }), 'utf8');
      await handle.close();
      return { acquired: true, token };
    } catch (err) {
      if (handle) {
        await handle.close().catch(() => {});
        await fs.rm(lockFile, { force: true }).catch(() => {});
        return { acquired: false, error: err };
      }
      if (TRANSIENT_FS_ERRORS.has(err?.code) && attempt === 0) {
        await sleep(25);
        continue;
      }
      if (err?.code !== 'EEXIST') {
        return { acquired: false, error: err };
      }
      const info = await fs.stat(lockFile).catch(() => null);
      if (!info) continue;
      if (await isLockStale(lockFile, staleMs) && await tryReclaimStaleLock(lockFile, staleMs)) {
        continue;
      }
      return { acquired: false, busy: true };
    }
  }
  return { acquired: false, busy: true };
}

async function ownsUpdateLock(lockFile, token) {
  return (await readLockMetadata(lockFile))?.token === token;
}

async function releaseUpdateLock(lockFile, token) {
  if (await ownsUpdateLock(lockFile, token)) {
    await fs.rm(lockFile, { force: true }).catch(() => {});
  }
}

async function renameWithRetry(from, to, attempts = 5) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      lastError = err;
      if (!TRANSIENT_FS_ERRORS.has(err?.code) || i === attempts - 1) throw err;
      await sleep(25 * (2 ** i));
    }
  }
  throw lastError;
}

async function touch(file, now) {
  const when = new Date(now);
  try {
    await fs.utimes(file, when, when);
  } catch {
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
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
  lockStaleMs = DATA_UPDATE_LOCK_STALE_MS,
  load = loadDetector,
  sources = DEFAULT_DATA_URLS,
} = {}) {
  if (!cache) throw new Error('cache path is required');
  if (!enabled) return loadLocalOnly(load, cache);

  let current = null;
  let localError = null;
  try {
    current = await loadLocalOnly(load, cache);
  } catch (err) {
    localError = err;
    // With auto-update enabled, a missing or unreadable cache can still be
    // replaced by a verified download.
  }

  const stamp = lastCheckPath(cache);
  // No stamp means the user has not checked since opting in (or since a
  // reinstall), so check on this detection. Future mtimes count as fresh.
  // This applies even when the local cache is missing or corrupt so repeated
  // failures back off for one interval instead of retrying every prompt.
  if (await isStampFresh(stamp, now, refreshIntervalMs)) {
    if (current) return current;
    throw localError || new Error('local reference cache is unavailable');
  }

  const lockFile = updateLockPath(cache);
  const lock = await tryAcquireUpdateLock(lockFile, lockStaleMs);
  if (!lock.acquired) {
    if (current) return current;
    try {
      return await loadLocalOnly(load, cache);
    } catch (err) {
      throw localError || err;
    }
  }

  const staging = `${cache}.update-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
  try {
    // Re-check the stamp while holding the lock in case another hook process
    // completed a check between our initial check and lock acquisition.
    if (await isStampFresh(stamp, now, refreshIntervalMs)) {
      try {
        return await loadLocalOnly(load, cache);
      } catch (err) {
        if (current) return current;
        throw localError || err;
      }
    }

    const fresh = await load({
      source: sources,
      cache: staging,
      ttl: SDK_CACHE_TTL_SECONDS,
    });
    await verifyCacheIntegrity(staging);

    // If this process stalled long enough for another process to reclaim the
    // lock, do not overwrite whatever newer state that owner committed.
    if (!(await ownsUpdateLock(lockFile, lock.token))) {
      try {
        return await loadLocalOnly(load, cache);
      } catch {
        if (current) return current;
        return fresh;
      }
    }

    // Re-read the live cache under the lock before swapping so an older mirror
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
    await renameWithRetry(staging, cache);
    await touch(stamp, now);
    return fresh;
  } catch (err) {
    // Record the attempt before rethrowing (even when no local cache exists)
    // so an offline/blocked host or corrupt cache waits for the next interval.
    if (await ownsUpdateLock(lockFile, lock.token)) {
      await touch(stamp, now);
    }
    if (!current) throw err;
    return current;
  } finally {
    await fs.rm(staging, { force: true }).catch(() => {});
    await releaseUpdateLock(lockFile, lock.token);
  }
}