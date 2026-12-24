import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Credential, Http, HttpResponse } from './types.js';

export interface HttpOptions {
  credentials: Credential[];
  concurrency: number;
  cacheDir?: string;
  noCache?: boolean;
  ttlMs?: number;
  onRequest?: () => void;
  onResponse?: () => void;
  timeoutMs?: number;
  userAgent?: string;
}

type Method = 'GET' | 'HEAD';

interface CacheEntry extends HttpResponse {
  time: number;
}

const DEFAULT_TTL = 60 * 60 * 1000;
const MAX_REDIRECTS = 5;

export function defaultCacheDir(): string {
  const env = process.env;
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, 'jvm-upgrade');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'jvm-upgrade');
  if (process.platform === 'win32') {
    return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'jvm-upgrade', 'cache');
  }
  return join(homedir(), '.cache', 'jvm-upgrade');
}

// A custom cache directory can contain unrelated files. Only touch names we generate.
const CACHE_FILE = /^[a-f0-9]{64}\.json(?:\.[a-f0-9]{12}\.tmp)?$/;

async function removeCacheFiles(dir: string, olderThan?: number): Promise<void> {
  const names = await readdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  const files = names.filter((name) => CACHE_FILE.test(name));
  // Bound outstanding filesystem operations even after scanning many projects.
  const batchSize = 64;
  const failures: unknown[] = [];
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = await Promise.allSettled(files.slice(i, i + batchSize).map(async (name) => {
      const file = join(dir, name);
      if (olderThan !== undefined) {
        const info = await stat(file).catch(() => undefined);
        if (!info || info.mtimeMs >= olderThan) return;
      }
      await rm(file, { force: true });
    }));
    for (const r of batch) if (r.status === 'rejected') failures.push(r.reason);
  }
  // One locked file must not keep the rest of the cache on disk.
  if (failures.length) throw failures[0];
}

export async function clearCache(dir: string): Promise<void> {
  await removeCacheFiles(dir);
  // The entries are gone. The directory itself can stay when it is a link, a mount or holds other files.
  await rmdir(dir).catch(() => {});
}

export function authHeader(url: string, credentials: Credential[]): string | undefined {
  const match = credentials
    .filter((c) => underPrefix(url, c.url) && sameOrigin(url, c.url))
    .sort((a, b) => b.url.length - a.url.length)[0];
  if (match?.token) return `Bearer ${match.token}`;
  if (match?.username !== undefined && match.password !== undefined) {
    return `Basic ${Buffer.from(`${match.username}:${match.password}`).toString('base64')}`;
  }
  const gh = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (gh && hostOf(url) === 'api.github.com') return `Bearer ${gh}`;
  return undefined;
}

function underPrefix(url: string, prefix: string): boolean {
  const base = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return url === prefix || url.startsWith(base);
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function limiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((r) => waiting.push(r));
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

async function readLocal(url: string, method: Method): Promise<HttpResponse> {
  try {
    const path = fileURLToPath(url);
    const { mtime } = await stat(path);
    const body = method === 'HEAD' ? '' : await readFile(path, 'utf8');
    return { status: 200, headers: { 'last-modified': mtime.toUTCString() }, body };
  } catch {
    return { status: 404, headers: {}, body: '' };
  }
}

async function atomicWrite(file: string, data: string): Promise<void> {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

function cacheable(method: Method, res: HttpResponse): boolean {
  if (method === 'GET') return res.status === 200 || res.status === 404;
  // A missing publish date passes --cooldown. Give the repository another chance next run.
  return res.status === 200 && Number.isFinite(Date.parse(res.headers['last-modified'] ?? ''));
}

const isRedirect = (status: number) => status >= 300 && status < 400;

/** Share pending requests, but retry failures and resolve fresh redirect locations on subsequent attempts. */
function share(
  pending: Map<string, Promise<HttpResponse>>,
  method: Method,
  key: string,
  load: () => Promise<HttpResponse>,
): Promise<HttpResponse> {
  let p = pending.get(key);
  if (!p) {
    p = load();
    pending.set(key, p);
    p.then((res) => cacheable(method, res) || pending.delete(key), () => pending.delete(key));
  }
  return p;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createHttp(opts: HttpOptions): Http & { close(): Promise<void> } {
  const ttl = opts.ttlMs ?? DEFAULT_TTL;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const cacheDir = opts.noCache ? undefined : opts.cacheDir;
  const limit = limiter(Math.max(1, opts.concurrency));
  const inflight = new Map<string, Promise<HttpResponse>>();
  const hops = new Map<string, Promise<HttpResponse>>();
  let dirReady: Promise<unknown> | undefined;

  const cacheFile = (key: string) =>
    join(cacheDir!, `${createHash('sha256').update(key).digest('hex')}.json`);

  async function readCache(key: string): Promise<HttpResponse | undefined> {
    if (!cacheDir) return undefined;
    const file = cacheFile(key);
    try {
      const entry = JSON.parse(await readFile(file, 'utf8')) as CacheEntry;
      const age = Date.now() - entry.time;
      // Stale entries are not deleted here: that races fresh writes from other processes.
      if (age >= 0 && age <= ttl && typeof entry.status === 'number' && typeof entry.body === 'string') {
        return { status: entry.status, headers: entry.headers ?? {}, body: entry.body };
      }
    } catch {
      // missing or corrupt entry
    }
    return undefined;
  }

  async function writeCache(key: string, res: HttpResponse): Promise<void> {
    if (!cacheDir) return;
    try {
      dirReady ??= mkdir(cacheDir, { recursive: true });
      await dirReady;
      await atomicWrite(cacheFile(key), JSON.stringify({ ...res, time: Date.now() }));
    } catch {
      // cache is best effort
    }
  }

  /** One request without following redirects. */
  async function fetchOnce(method: Method, url: string, auth?: string): Promise<HttpResponse> {
    const res = await fetch(url, {
      method,
      headers: { 'user-agent': opts.userAgent ?? 'jvm-upgrade', ...(auth && { authorization: auth }) },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const wantsBody = method === 'GET' && !isRedirect(res.status);
    if (!wantsBody) await res.body?.cancel();
    return { status: res.status, headers: Object.fromEntries(res.headers), body: wantsBody ? await res.text() : '' };
  }

  async function fetchWithRetry(method: Method, url: string, auth?: string): Promise<HttpResponse> {
    return limit(async () => {
      opts.onRequest?.();
      try {
        try {
          const res = await fetchOnce(method, url, auth);
          if (res.status < 500 && res.status !== 429) return res;
        } catch {
          // retried below
        }
        await sleep(300);
        return await fetchOnce(method, url, auth);
      } finally {
        opts.onResponse?.();
      }
    });
  }

  /**
   * Repositories often redirect to files that are requested directly too: the Gradle Plugin Portal sends every
   * library to Maven Central. Each hop is shared on its own, so redirects never wait for each other in a circle.
   */
  async function network(method: Method, url: string, auth?: string): Promise<HttpResponse> {
    let current = url;
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      const hop = current;
      const res =
        auth && sameOrigin(hop, url)
          ? await fetchWithRetry(method, hop, auth)
          : await share(hops, method, `${method} ${hop}`, () => fetchWithRetry(method, hop));
      const location = res.headers.location;
      if (!isRedirect(res.status) || !location) return res;
      current = new URL(location, current).toString();
    }
    throw new Error(`Too many redirects: ${url}`);
  }

  function request(method: Method, url: string): Promise<HttpResponse> {
    const key = method === 'GET' ? url : `${method} ${url}`;
    return share(inflight, method, key, async () => {
      if (url.startsWith('file:')) return readLocal(url, method);
      const auth = authHeader(url, opts.credentials);
      if (auth) return network(method, url, auth);
      const cached = await readCache(key);
      if (cached && cacheable(method, cached)) return cached;
      const res = await network(method, url);
      if (cacheable(method, res)) await writeCache(key, res);
      return res;
    });
  }

  return {
    get: (url) => request('GET', url),
    head: (url) => request('HEAD', url),
    async close() {
      if (cacheDir) await removeCacheFiles(cacheDir, Date.now() - ttl).catch(() => {});
    },
  };
}
