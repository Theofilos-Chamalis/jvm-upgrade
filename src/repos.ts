import { GOOGLE } from './scan/repos.js';
import type { Dependency, Http } from './types.js';

type DepRef = Pick<Dependency, 'group' | 'artifact' | 'kind' | 'repositories'>;

export interface VersionsResult {
  versions: string[];
  repoOf: Map<string, string>;
  errors: string[];
}

interface GradleVersion {
  version: string;
  buildTime?: string;
  snapshot?: boolean;
  nightly?: boolean;
  releaseNightly?: boolean;
  broken?: boolean;
}

const GRADLE_VERSIONS_URL = 'https://services.gradle.org/versions/all';

const googleGroups = new WeakMap<Http, Promise<Set<string> | undefined>>();
const gradleBuildTimes = new WeakMap<Http, Promise<Map<string, string>>>();
const publishedMemo = new WeakMap<Http, Map<string, Promise<Date | undefined>>>();

export function artifactPath(group: string, artifact: string): string {
  return `${group.replaceAll('.', '/')}/${artifact}`;
}

export function parseMetadata(xml: string): string[] {
  const found = new Set<string>();
  const block = /<versions>([\s\S]*?)<\/versions>/.exec(xml)?.[1] ?? '';
  for (const m of block.matchAll(/<version>\s*([^<\s]+)\s*<\/version>/g)) found.add(m[1]!);
  for (const tag of ['latest', 'release']) {
    const m = new RegExp(`<${tag}>\\s*([^<\\s]+)\\s*</${tag}>`).exec(xml);
    if (m) found.add(m[1]!);
  }
  return [...found];
}

export function parseGradleBuildTime(value: string): Date | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})([+-]\d{4})?$/.exec(value);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s, tz = '+0000'] = m;
  const date = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}${tz.slice(0, 3)}:${tz.slice(3)}`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function loadGradle(http: Http): Promise<Map<string, string>> {
  let p = gradleBuildTimes.get(http);
  if (!p) {
    p = (async () => {
      const res = await http.get(GRADLE_VERSIONS_URL);
      if (res.status !== 200) throw new Error(`${GRADLE_VERSIONS_URL}: HTTP ${res.status}`);
      const list = JSON.parse(res.body) as GradleVersion[];
      const usable = list.filter((v) => !v.snapshot && !v.nightly && !v.broken && !v.releaseNightly);
      return new Map(usable.map((v) => [v.version, v.buildTime ?? '']));
    })();
    p.catch(() => gradleBuildTimes.delete(http));
    gradleBuildTimes.set(http, p);
  }
  return p;
}

/** The published SHA-256 of a Gradle distribution. */
export async function fetchGradleChecksum(http: Http, version: string, distribution: 'bin' | 'all'): Promise<string> {
  const url = `https://services.gradle.org/distributions/gradle-${version}-${distribution}.zip.sha256`;
  const res = await http.get(url);
  const checksum = res.body.trim();
  if (res.status !== 200 || !/^[0-9a-f]{64}$/i.test(checksum)) throw new Error(`${url}: no checksum (HTTP ${res.status})`);
  return checksum;
}

async function fetchGithubTags(http: Http, owner: string, repo: string): Promise<string[]> {
  const url = `https://api.github.com/repos/${owner}/${repo}/tags?per_page=100`;
  const res = await http.get(url);
  if (res.status === 404) return [];
  if (res.status !== 200) throw new Error(`${url}: HTTP ${res.status}`);
  const tags = JSON.parse(res.body) as { name: string }[];
  return tags.map((t) => t.name.replace(/^v(?=\d)/i, ''));
}

/** Only use negative lookups when the entire index matches Google's flat list of groups. */
function parseGoogleGroups(xml: string): Set<string> | undefined {
  const body = /^\s*(?:<\?xml[^?]*\?>\s*)?<metadata>([\s\S]*)<\/metadata>\s*$/.exec(xml)?.[1]?.trim();
  if (!body) return undefined;
  const groups = new Set<string>();
  const entry = /<([\w.-]+)\s*\/>\s*/y;
  while (entry.lastIndex < body.length) {
    const match = entry.exec(body);
    if (!match) return undefined;
    groups.add(match[1]!);
  }
  return groups;
}

function loadGoogleGroups(http: Http): Promise<Set<string> | undefined> {
  let p = googleGroups.get(http);
  if (!p) {
    p = http.get(`${GOOGLE}master-index.xml`).then(
      (res) => res.status === 200 ? parseGoogleGroups(res.body) : undefined,
      () => undefined,
    );
    googleGroups.set(http, p);
  }
  return p;
}

/** JitPack answers 401, not 404, for coordinates it cannot match to a public Git repository. */
class JitpackUnknownError extends Error {}

async function versionsFromRepo(http: Http, dep: DepRef, repo: string): Promise<string[]> {
  const url = `${repo}${artifactPath(dep.group, dep.artifact)}/maven-metadata.xml`;
  const res = await http.get(url);
  if (res.status === 200) {
    // Some proxies answer 200 with an HTML page instead of 404 or 401.
    if (!res.body.includes('<metadata')) throw new Error(`${url}: not a maven-metadata.xml response`);
    return parseMetadata(res.body);
  }
  const jitpack = repo.includes('jitpack.io');
  const unknownToJitpack = jitpack && res.status === 401;
  if (res.status === 404 || unknownToJitpack) {
    // JitPack: com.github.Owner:Repo, or com.github.Owner.Repo:Module for multi-module builds.
    const [, , owner, ghRepo = dep.artifact] = dep.group.split('.');
    const tags =
      jitpack && dep.group.startsWith('com.github.') && owner
        ? await fetchGithubTags(http, owner, ghRepo)
        : [];
    // It can also be a private repository, so an empty result is still reported.
    if (unknownToJitpack && !tags.length) throw new JitpackUnknownError(`${url}: HTTP 401 (unknown or private)`);
    return tags;
  }
  throw new Error(`${url}: HTTP ${res.status}`);
}

export async function fetchVersions(http: Http, dep: DepRef): Promise<VersionsResult> {
  const repoOf = new Map<string, string>();
  if (dep.kind === 'gradle') {
    try {
      return { versions: [...(await loadGradle(http)).keys()], repoOf, errors: [] };
    } catch (err) {
      return { versions: [], repoOf, errors: [errorText(err)] };
    }
  }
  const lookup = async (repo: string) => {
    try {
      return { repo, versions: await versionsFromRepo(http, dep, repo) };
    } catch (err) {
      return { repo, versions: [], error: `${repo}: ${errorText(err)}`, unknown: err instanceof JitpackUnknownError };
    }
  };

  const results = await Promise.all(dep.repositories.map(async (repo) => {
    if (repo === GOOGLE && dep.repositories.length > 1 && (await loadGoogleGroups(http))?.has(dep.group) === false) {
      return undefined;
    }
    return lookup(repo);
  }));
  // The index can lag a new publication. Don't let a skipped lookup leave the dependency unresolved.
  const skipped = results.indexOf(undefined);
  if (skipped !== -1 && !results.some((r) => r?.versions.length)) results[skipped] = await lookup(GOOGLE);

  const found = results.some((r) => r?.versions.length);
  const errors: string[] = [];
  for (const result of results) {
    if (!result) continue;
    // Another repository has the library, so JitPack not knowing it is no problem.
    if (result.error && !(result.unknown && found)) errors.push(result.error);
    for (const v of result.versions) if (!repoOf.has(v)) repoOf.set(v, result.repo);
  }
  return { versions: [...repoOf.keys()], repoOf, errors };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function publishedAt(http: Http, dep: DepRef, version: string, repo?: string): Promise<Date | undefined> {
  if (dep.kind === 'gradle') {
    const time = (await loadGradle(http).catch(() => undefined))?.get(version);
    return time ? parseGradleBuildTime(time) : undefined;
  }
  const base = repo ?? dep.repositories[0];
  if (!base) return undefined;
  const url = `${base}${artifactPath(dep.group, dep.artifact)}/${version}/${dep.artifact}-${version}.pom`;
  const res = await http.head(url).catch(() => undefined);
  const header = res?.status === 200 ? res.headers['last-modified'] : undefined;
  if (!header) return undefined;
  const date = new Date(header);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export function fetchPublishedAt(http: Http, dep: DepRef, version: string, repo?: string): Promise<Date | undefined> {
  let memo = publishedMemo.get(http);
  if (!memo) publishedMemo.set(http, (memo = new Map()));
  const key = `${dep.kind}|${dep.group}:${dep.artifact}:${version}|${repo ?? dep.repositories[0] ?? ''}`;
  let p = memo.get(key);
  if (!p) memo.set(key, (p = publishedAt(http, dep, version, repo)));
  return p;
}

export async function fetchPom(
  http: Http,
  group: string,
  artifact: string,
  version: string,
  repo: string,
): Promise<string | undefined> {
  const url = `${repo}${artifactPath(group, artifact)}/${version}/${artifact}-${version}.pom`;
  const res = await http.get(url).catch(() => undefined);
  return res?.status === 200 ? res.body : undefined;
}
