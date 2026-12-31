import { Unzip, UnzipInflate, type UnzipFile } from 'fflate';

/**
 * Offline games cache.
 *
 * Each archive is fetched from a deliberately boring static path, expanded in
 * the page, and written into the Cache API under a virtual prefix. A tiny
 * service worker (public/v/sw.js) serves those prefixes. Both archives are
 * hidden while online.
 */

export type OfflineGameId = 'arcade' | 'cstimer';

interface ArchiveDef {
  zipPath: string;
  cacheName: string;
  prefix: string;
  version: string;
  versionFile: string;
  entryPath: string;
  /** Hidden while online (online requests get a 404). */
  stealth: boolean;
}

const ARCHIVES: Record<OfflineGameId, ArchiveDef> = {
  // Game collection launcher (Cookie Clicker, Dino, Doodle Jump, GeoDash, …).
  arcade: {
    zipPath: '/a/2b7d3f9c.zip',
    cacheName: 'study-offline-v1',
    prefix: '/v/d/',
    version: 'cookieclicker-2.058',
    versionFile: 'Version1/archive-version.txt',
    entryPath: 'Version1/index.html',
    stealth: true,
  },
  // Standalone csTimer page, served at /v/c/Version1/index.html while offline.
  cstimer: {
    zipPath: '/a/9c2f4a71.zip',
    cacheName: 'study-offline-cstimer-v1',
    prefix: '/v/c/',
    version: 'cstimer-offline-2026-12-31-simple-3d-v3',
    versionFile: 'Version1/archive-version.txt',
    entryPath: 'Version1/index.html',
    stealth: true,
  },
};

export function isStealthGame(game: OfflineGameId): boolean {
  return ARCHIVES[game].stealth;
}

function encodedPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** Virtual entry point for the extracted game page. */
export function getGamesEntry(game: OfflineGameId): string {
  const def = ARCHIVES[game];
  return `${def.prefix}${encodedPath(def.entryPath)}`;
}

export interface GamesProgress {
  phase: 'download' | 'extract';
  /** Bytes downloaded (download phase) */
  loaded: number;
  /** Total bytes when known (download phase) */
  total: number;
  /** Files written so far (extract phase) */
  files: number;
}

const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  wasm: 'application/wasm',
  gz: 'application/gzip',
  swf: 'application/x-shockwave-flash',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  xml: 'application/xml',
};

function mimeFor(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return MIME[ext] ?? 'application/octet-stream';
}

function cacheKey(prefix: string, path: string): string {
  return new URL(prefix + encodedPath(path), window.location.origin).href;
}

function normalizePath(name: string): string | null {
  const path = name.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!path || path.endsWith('/')) return null;
  const segments = path.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  return path;
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** True when the archive has been fully expanded into the cache. */
export async function hasGames(game: OfflineGameId): Promise<boolean> {
  if (typeof caches === 'undefined') return false;
  const def = ARCHIVES[game];
  try {
    const cache = await caches.open(def.cacheName);
    return !!(await cache.match(cacheKey(def.prefix, def.entryPath)));
  } catch {
    return false;
  }
}

/** True when the cached archive matches the version this build expects. */
export async function isCurrentGames(game: OfflineGameId): Promise<boolean> {
  if (typeof caches === 'undefined') return false;
  const def = ARCHIVES[game];
  try {
    const cache = await caches.open(def.cacheName);
    const response = await cache.match(cacheKey(def.prefix, def.versionFile));
    if (!response) return false;
    return (await response.text()).trim() === def.version;
  } catch {
    return false;
  }
}

let workerPromise: Promise<ServiceWorkerRegistration> | null = null;

function waitForActivation(
  registration: ServiceWorkerRegistration,
  waitForUpdate = false
): Promise<void> {
  if (!waitForUpdate && registration.active) return Promise.resolve();
  const worker = registration.installing ?? registration.waiting;
  if (!worker) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (worker.state === 'activated' || worker.state === 'redundant') {
        worker.removeEventListener('statechange', check);
        resolve();
      }
    };
    worker.addEventListener('statechange', check);
    check();
  });
}

/**
 * Register (or reuse) the worker that serves the archives. Its scope is `/v/`,
 * never `/`, so it cannot control or reload the actual site pages.
 */
export function ensureWorker(): Promise<ServiceWorkerRegistration> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return Promise.reject(new Error('Service workers are unavailable'));
  }
  if (!workerPromise) {
    workerPromise = (async () => {
      // Reuse an existing registration so this never depends on the network
      // (calling register() while offline triggers an update check).
      const existing = await navigator.serviceWorker.getRegistration('/v/');
      if (existing) {
        // Online: pick up a newly deployed worker (e.g. one that serves a new
        // archive prefix) before relying on the registration.
        if (navigator.onLine) {
          try {
            await existing.update();
            if (existing.installing || existing.waiting) {
              await waitForActivation(existing, true);
            }
          } catch {
            // Offline or update check failed; keep the current worker.
          }
        }
        await waitForActivation(existing);
        return existing;
      }
      const registration = await navigator.serviceWorker.register('/v/sw.js', { scope: '/v/' });
      await waitForActivation(registration);
      return registration;
    })().catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

/**
 * Tell the worker whether the page considers the device offline. The worker
 * still refuses to serve the stealth archive while it sees a live connection;
 * this hint covers platforms where workers misreport navigator.onLine.
 */
export async function setArchiveOffline(offline: boolean): Promise<void> {
  try {
    const registration = await ensureWorker();
    const worker = registration.active;
    if (!worker) return;

    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      const timer = setTimeout(resolve, 400);
      channel.port1.onmessage = () => {
        clearTimeout(timer);
        resolve();
      };
      worker.postMessage({ type: offline ? 'archive:offline' : 'archive:online' }, [channel.port2]);
    });
  } catch {
    // The worker falls back to its own connection check.
  }
}

const pending = new Map<OfflineGameId, Promise<void>>();

/**
 * Download and expand a games archive. Safe to call repeatedly: concurrent
 * calls share one task and completed caches are reused.
 */
export function ensureGames(
  game: OfflineGameId,
  onProgress?: (progress: GamesProgress) => void
): Promise<void> {
  let task = pending.get(game);
  if (!task) {
    task = run(game, onProgress).finally(() => {
      pending.delete(game);
    });
    pending.set(game, task);
  }
  return task;
}

async function run(
  game: OfflineGameId,
  onProgress?: (progress: GamesProgress) => void
): Promise<void> {
  if (typeof caches === 'undefined' || typeof window === 'undefined') {
    throw new Error('Cache API is unavailable');
  }

  await ensureWorker();

  const def = ARCHIVES[game];

  if (await isCurrentGames(game)) {
    onProgress?.({ phase: 'extract', loaded: 0, total: 0, files: 0 });
    return;
  }

  const response = await fetch(def.zipPath, {
    cache: 'no-store',
    credentials: 'same-origin',
  });
  if (!response.ok || !response.body) {
    throw new Error(`Archive unavailable (${response.status})`);
  }

  // Replace the old archive only after the new download is available. An
  // offline or failed attempt must leave an older playable cache untouched.
  await caches.delete(def.cacheName);
  const cache = await caches.open(def.cacheName);

  const total = Number(response.headers.get('content-length') ?? 0) || 0;

  let writeError: unknown = null;
  let files = 0;
  let writeChain: Promise<void> = Promise.resolve();

  const queueWrite = (url: string, blob: Blob) => {
    writeChain = writeChain.then(async () => {
      if (writeError) return;
      try {
        await cache.put(url, new Response(blob, { headers: { 'content-type': blob.type } }));
      } catch (err) {
        writeError = err;
      }
    });
  };

  const handleFile = (file: UnzipFile) => {
    const path = normalizePath(file.name);
    if (!path) {
      file.ondata = () => {};
      file.start();
      return;
    }

    const parts: Uint8Array[] = [];
    let size = 0;

    file.ondata = (err, chunk, final) => {
      if (err) {
        writeError = err;
        return;
      }
      if (chunk && chunk.byteLength > 0) {
        parts.push(chunk);
        size += chunk.byteLength;
      }
      if (!final) return;

      let bytes = parts.length === 1 ? parts[0] : concat(parts, size);
      if (/\.html?$/i.test(path)) {
        // The dino build registers its own service worker, which would claim a
        // scope inside the cached tree and interfere with the archive worker.
        const text = new TextDecoder().decode(bytes);
        if (text.includes('register-sw.js')) {
          bytes = new TextEncoder().encode(
            text.replace(/<script\b[^>]*\bsrc=["'][^"']*register-sw\.js["'][^>]*>\s*<\/script>/gi, '')
          );
        }
      }

      files += 1;
      queueWrite(
        cacheKey(def.prefix, path),
        new Blob([bytes as unknown as BlobPart], { type: mimeFor(path) })
      );
      onProgress?.({ phase: 'extract', loaded: size, total: 0, files });
    };

    file.start();
  };

  const unzip = new Unzip(handleFile);
  unzip.register(UnzipInflate);
  const reader = response.body.getReader();
  let loaded = 0;
  let lastYield = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      unzip.push(new Uint8Array(0), true);
      break;
    }
    loaded += value.byteLength;
    unzip.push(value, false);
    onProgress?.({ phase: 'download', loaded, total, files });

    // Let cache writes and paint run during the expansion.
    if (loaded - lastYield > 4 * 1024 * 1024) {
      lastYield = loaded;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  await writeChain;
  if (writeError) throw writeError;

  if (!(await isCurrentGames(game))) {
    throw new Error('Archive did not contain the expected game set');
  }

  try {
    await navigator.storage?.persist?.();
  } catch {
    // Best effort only.
  }
}
