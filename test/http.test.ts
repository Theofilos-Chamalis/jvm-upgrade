import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile, mkdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHeader, clearCache, createHttp, defaultCacheDir } from '../src/http.js';

const cacheName = (url: string) => `${createHash('sha256').update(url).digest('hex')}.json`;

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function serve(handler: Handler): Promise<{ url: string; server: Server }> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, server };
}

const servers: Server[] = [];
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'jvmup-http-'));
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  await rm(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function start(handler: Handler) {
  const s = await serve(handler);
  servers.push(s.server);
  return s.url;
}

describe('authHeader', () => {
  const creds = [
    { url: 'https://repo.example.com/', username: 'u', password: 'p' },
    { url: 'https://repo.example.com/private/', token: 'tok' },
  ];

  it('picks the longest matching prefix', () => {
    expect(authHeader('https://repo.example.com/private/a.xml', creds)).toBe('Bearer tok');
    expect(authHeader('https://repo.example.com/public/a.xml', creds)).toBe(
      `Basic ${Buffer.from('u:p').toString('base64')}`,
    );
  });

  it('does not match other origins with a shared string prefix', () => {
    expect(authHeader('https://repo.example.com.evil.io/x', creds)).toBeUndefined();
    expect(authHeader('https://other.example.com/x', creds)).toBeUndefined();
  });

  it('matches credential urls on path boundaries', () => {
    const noSlash = [{ url: 'https://repo.example.com/maven', token: 'tok' }];
    expect(authHeader('https://repo.example.com/maven/a.xml', noSlash)).toBe('Bearer tok');
    expect(authHeader('https://repo.example.com/maven-other/a.xml', noSlash)).toBeUndefined();
  });

  it('uses GITHUB_TOKEN only for api.github.com', () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghtok');
    expect(authHeader('https://api.github.com/repos/a/b', [])).toBe('Bearer ghtok');
    expect(authHeader('https://raw.githubusercontent.com/a/b', [])).toBeUndefined();
  });
});

describe('createHttp', () => {
  it('sends auth and does not leak it across a redirect to another origin', async () => {
    const seen: (string | undefined)[] = [];
    const other = await start((req, res) => {
      seen.push(req.headers.authorization);
      res.end('ok');
    });
    const main = await start((req, res) => {
      seen.push(req.headers.authorization);
      res.writeHead(302, { location: `${other}file` }).end();
    });
    const http = createHttp({ credentials: [{ url: main, token: 'secret' }], concurrency: 2 });
    const res = await http.get(`${main}x`);
    expect(res.body).toBe('ok');
    expect(seen).toEqual(['Bearer secret', undefined]);
  });

  it('downloads a redirect target once when it is also requested directly', async () => {
    const hits: string[] = [];
    const central = await start((req, res) => {
      hits.push(req.url!);
      setTimeout(() => res.end('metadata'), 20);
    });
    const portal = await start((req, res) => void res.writeHead(303, { location: `${central}${req.url!.slice(1)}` }).end());
    const http = createHttp({ credentials: [], concurrency: 1 });
    const all = await Promise.all([http.get(`${central}a`), http.get(`${portal}a`), http.get(`${portal}b`)]);
    expect(all.map((r) => r.body)).toEqual(['metadata', 'metadata', 'metadata']);
    expect(hits.sort()).toEqual(['/a', '/b']);
  });

  it('does not share an authenticated request with a redirect that has no credentials', async () => {
    const seen: (string | undefined)[] = [];
    const secret = await start((req, res) => {
      seen.push(req.headers.authorization);
      res.statusCode = req.headers.authorization ? 200 : 401;
      res.end(req.headers.authorization ? 'secret' : '');
    });
    const open = await start((_req, res) => void res.writeHead(302, { location: `${secret}a` }).end());
    const http = createHttp({ credentials: [{ url: secret, token: 't' }], concurrency: 4 });
    const [direct, redirected] = await Promise.all([http.get(`${secret}a`), http.get(`${open}a`)]);
    expect(direct.body).toBe('secret');
    expect(redirected.status).toBe(401);
    expect(seen.sort()).toEqual(['Bearer t', undefined]);
  });

  it('gives up on repositories that redirect to each other', async () => {
    let b = '';
    const a = await start((_req, res) => void res.writeHead(302, { location: b }).end());
    b = await start((_req, res) => void res.writeHead(302, { location: a }).end());
    const http = createHttp({ credentials: [], concurrency: 1 });
    const results = await Promise.allSettled([http.get(a), http.get(b)]);
    for (const r of results) expect(String((r as PromiseRejectedResult).reason)).toContain('Too many redirects');
  });

  it('caches HEAD answers apart from GET', async () => {
    const methods: string[] = [];
    const url = await start((req, res) => {
      methods.push(req.method!);
      res.setHeader('last-modified', 'Wed, 21 Oct 2015 07:28:00 GMT');
      res.end('body');
    });
    const cacheDir = join(dir, 'cache');
    for (let i = 0; i < 2; i++) {
      const http = createHttp({ credentials: [], concurrency: 1, cacheDir });
      expect((await http.head(url)).headers['last-modified']).toBe('Wed, 21 Oct 2015 07:28:00 GMT');
      expect((await http.get(url)).body).toBe('body');
    }
    expect(methods).toEqual(['HEAD', 'GET']);
  });

  it('refreshes a redirect after its target fails', async () => {
    let redirects = 0;
    const url = await start((req, res) => {
      if (req.url === '/') res.writeHead(302, { location: `/link-${++redirects}` }).end();
      else if (req.url === '/link-1') res.writeHead(403).end();
      else res.end('metadata');
    });
    const http = createHttp({ credentials: [], concurrency: 1 });
    expect((await http.get(url)).status).toBe(403);
    expect((await http.get(url)).body).toBe('metadata');
  });

  it.each([
    [404, undefined],
    [200, undefined],
    [200, 'invalid'],
  ] as const)('rechecks missing publish dates after HEAD %s with %s', async (status, header) => {
    let hits = 0;
    const date = 'Wed, 21 Oct 2015 07:28:00 GMT';
    const url = await start((_req, res) => {
      const first = ++hits === 1;
      res.statusCode = first ? status : 200;
      if (!first || header) res.setHeader('last-modified', first ? header! : date);
      res.end();
    });
    const opts = { credentials: [], concurrency: 1, cacheDir: dir };
    await createHttp(opts).head(url);
    expect((await createHttp(opts).head(url)).headers['last-modified']).toBe(date);
  });

  it('limits concurrent requests', async () => {
    let inFlight = 0;
    let max = 0;
    const url = await start((_req, res) => {
      inFlight++;
      max = Math.max(max, inFlight);
      setTimeout(() => {
        inFlight--;
        res.end('x');
      }, 20);
    });
    const http = createHttp({ credentials: [], concurrency: 2 });
    await Promise.all(Array.from({ length: 8 }, (_, i) => http.get(`${url}${i}`)));
    expect(max).toBe(2);
  });

  it('dedupes identical concurrent GETs', async () => {
    let hits = 0;
    const url = await start((_req, res) => {
      hits++;
      setTimeout(() => res.end('x'), 10);
    });
    const http = createHttp({ credentials: [], concurrency: 4 });
    await Promise.all([http.get(url), http.get(url), http.get(url)]);
    expect(hits).toBe(1);
  });

  it('retries once on 5xx', async () => {
    let hits = 0;
    const url = await start((_req, res) => {
      hits++;
      res.statusCode = hits === 1 ? 503 : 200;
      res.end('ok');
    });
    const res = await createHttp({ credentials: [], concurrency: 1 }).get(url);
    expect(res.status).toBe(200);
    expect(hits).toBe(2);
  });

  it('does not memoize 5xx responses for later GETs', async () => {
    let hits = 0;
    const url = await start((_req, res) => {
      hits++;
      res.statusCode = hits <= 2 ? 503 : 200;
      res.end('ok');
    });
    const http = createHttp({ credentials: [], concurrency: 1 });
    expect((await http.get(url)).status).toBe(503);
    expect((await http.get(url)).status).toBe(200);
  });

  it('memoizes 200 responses for the whole run', async () => {
    let hits = 0;
    const url = await start((_req, res) => {
      hits++;
      res.end('ok');
    });
    const http = createHttp({ credentials: [], concurrency: 1 });
    await http.get(url);
    await http.get(url);
    expect(hits).toBe(1);
  });

  it('answers HEAD on file:// urls with Last-Modified and no body', async () => {
    const file = join(dir, 'a.pom');
    await writeFile(file, '<project/>');
    const when = new Date('2020-01-02T03:04:05Z');
    await utimes(file, when, when);
    const res = await createHttp({ credentials: [], concurrency: 1 }).head(pathToFileURL(file).href);
    expect(res.status).toBe(200);
    expect(res.body).toBe('');
    expect(new Date(res.headers['last-modified']!)).toEqual(when);
  });

  it('treats a corrupt or future-dated cache entry as a miss', async () => {
    let hits = 0;
    const url = await start((_req, res) => {
      hits++;
      res.end('fresh');
    });
    const cacheDir = join(dir, 'cache');
    await mkdir(cacheDir);
    await writeFile(join(cacheDir, cacheName(`${url}a`)), JSON.stringify({ time: Date.now() }));
    await writeFile(join(cacheDir, cacheName(`${url}b`)), JSON.stringify({ status: 200, headers: {}, body: 'old', time: Date.now() + 1e9 }));
    await writeFile(join(cacheDir, cacheName(`${url}c`)), '{not json');
    const http = createHttp({ credentials: [], concurrency: 1, cacheDir });
    for (const p of ['a', 'b', 'c']) expect((await http.get(`${url}${p}`)).body).toBe('fresh');
    expect(hits).toBe(3);
  });

  it('reads file:// urls and returns 404 when missing', async () => {
    await writeFile(join(dir, 'a.xml'), '<x/>');
    const http = createHttp({ credentials: [], concurrency: 1 });
    expect((await http.get(pathToFileURL(join(dir, 'a.xml')).href)).body).toBe('<x/>');
    expect((await http.get(pathToFileURL(join(dir, 'b.xml')).href)).status).toBe(404);
  });

  it('caches 200 and 404 on disk and reuses them in a new client', async () => {
    let hits = 0;
    const url = await start((req, res) => {
      hits++;
      res.statusCode = req.url === '/missing' ? 404 : 200;
      res.end('body');
    });
    const cacheDir = join(dir, 'cache');
    const first = createHttp({ credentials: [], concurrency: 1, cacheDir });
    await first.get(`${url}ok`);
    await first.get(`${url}missing`);
    const files = await readdir(cacheDir);
    expect(files).toHaveLength(2);
    expect(files.every((f) => f.endsWith('.json'))).toBe(true);
    const second = createHttp({ credentials: [], concurrency: 1, cacheDir });
    expect((await second.get(`${url}ok`)).body).toBe('body');
    expect((await second.get(`${url}missing`)).status).toBe(404);
    expect(hits).toBe(2);
  });

  it('does not cache 500s, authenticated responses, or with noCache', async () => {
    const url = await start((req, res) => {
      res.statusCode = req.url === '/err' ? 500 : 200;
      res.end('x');
    });
    const cacheDir = join(dir, 'cache');
    await createHttp({ credentials: [], concurrency: 1, cacheDir }).get(`${url}err`);
    await createHttp({ credentials: [{ url, token: 't' }], concurrency: 1, cacheDir }).get(`${url}a`);
    await createHttp({ credentials: [], concurrency: 1, cacheDir, noCache: true }).get(`${url}b`);
    expect(await readdir(cacheDir).catch(() => [])).toEqual([]);
  });

  it('ignores and deletes expired entries, and prunes on close', async () => {
    let hits = 0;
    const url = await start((_req, res) => {
      hits++;
      res.end(`v${hits}`);
    });
    const cacheDir = join(dir, 'cache');
    const http = createHttp({ credentials: [], concurrency: 1, cacheDir, ttlMs: 1000 });
    await http.get(`${url}a`);
    await http.get(`${url}b`);
    const fileA = cacheName(`${url}a`);
    const fileB = cacheName(`${url}b`);
    for (const f of [fileA, fileB]) {
      const p = join(cacheDir, f);
      const entry = JSON.parse(await readFile(p, 'utf8'));
      const old = Date.now() - 5000;
      await writeFile(p, JSON.stringify({ ...entry, time: old }));
      await utimes(p, new Date(old), new Date(old));
    }
    await writeFile(join(cacheDir, 'stale.tmp'), '');
    const fresh = createHttp({ credentials: [], concurrency: 1, cacheDir, ttlMs: 1000 });
    expect((await fresh.get(`${url}a`)).body).toBe('v3');
    await fresh.close();
    const left = await readdir(cacheDir);
    expect(left).toHaveLength(2);
    expect(left).toContain(fileA);
    expect(left).toContain('stale.tmp');
    expect(left).not.toContain(fileB);
  });

  it('only prunes expired cache entries and their temporary files', async () => {
    const tmp = `${cacheName('x')}.123456abcdef.tmp`;
    const unrelated = ['project.json', 'notes.tmp'];
    for (const name of [tmp, ...unrelated]) {
      const file = join(dir, name);
      await writeFile(file, '{}');
      await utimes(file, 1, 1);
    }
    await createHttp({ credentials: [], concurrency: 1, cacheDir: dir }).close();
    expect((await readdir(dir)).sort()).toEqual(unrelated.sort());
  });

  it('keeps pruning when an entry cannot be removed', async () => {
    const entry = (i: number) => `${String(i).padStart(64, '0')}.json`;
    await mkdir(join(dir, entry(0)));
    for (let i = 1; i <= 200; i++) await writeFile(join(dir, entry(i)), '{}');
    for (let i = 0; i <= 200; i++) await utimes(join(dir, entry(i)), 1, 1);
    await createHttp({ credentials: [], concurrency: 1, cacheDir: dir }).close();
    expect(await readdir(dir)).toEqual([entry(0)]);
  });

  it('leaves no temp files after writes', async () => {
    const url = await start((_req, res) => res.end('x'));
    const cacheDir = join(dir, 'cache');
    const http = createHttp({ credentials: [], concurrency: 4, cacheDir });
    await Promise.all(Array.from({ length: 5 }, (_, i) => http.get(`${url}${i}`)));
    expect((await readdir(cacheDir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('removes the temp file when the write fails', async () => {
    const url = await start((_req, res) => res.end('x'));
    const cacheDir = join(dir, 'cache');
    await mkdir(cacheDir);
    const http = createHttp({ credentials: [], concurrency: 1, cacheDir });
    const target = join(cacheDir, cacheName(url));
    await mkdir(target);
    await writeFile(join(target, 'blocker'), '');
    expect((await http.get(url)).body).toBe('x');
    expect((await readdir(cacheDir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('cache dir helpers', () => {
  it('honors XDG_CACHE_HOME', () => {
    vi.stubEnv('XDG_CACHE_HOME', '/xdg');
    expect(defaultCacheDir()).toBe(join('/xdg', 'jvm-upgrade'));
  });

  it('clearCache preserves unrelated files in a custom cache directory', async () => {
    const cacheDir = join(dir, 'shared');
    await mkdir(cacheDir);
    await writeFile(join(cacheDir, 'settings.json'), '{}');
    await writeFile(join(cacheDir, cacheName('entry')), '{}');
    await clearCache(cacheDir);
    expect(await readdir(cacheDir)).toEqual(['settings.json']);
  });

  it('clearCache empties a cache directory that is a link', async () => {
    const target = join(dir, 'target');
    const link = join(dir, 'link');
    await mkdir(target);
    await symlink(target, link, 'junction');
    await writeFile(join(link, cacheName('entry')), '{}');
    await clearCache(link);
    expect(await readdir(target)).toEqual([]);
  });

  it('clearCache reports entries it cannot remove', async () => {
    await mkdir(join(dir, cacheName('entry')));
    await expect(clearCache(dir)).rejects.toThrow();
  });

  it('clearCache removes the directory', async () => {
    const cacheDir = join(dir, 'cache');
    await mkdir(cacheDir);
    await writeFile(join(cacheDir, cacheName('entry')), '{}');
    await clearCache(cacheDir);
    await expect(readdir(cacheDir)).rejects.toThrow();
  });
});
