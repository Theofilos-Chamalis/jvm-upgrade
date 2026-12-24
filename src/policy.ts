import type { Candidates, PolicyOptions, Target } from './types.js';
import { compareVersions, isPrerelease, isSameLine, isSnapshot, upgradeLevel } from './version.js';

const DAY_MS = 86_400_000;

export async function selectCandidates(
  current: string,
  versions: string[],
  opts: PolicyOptions,
  publishedAt: (v: string) => Promise<Date | undefined>,
): Promise<Candidates> {
  const allowSnapshot = isSnapshot(current);
  const allowPre = opts.pre || isPrerelease(current);
  const allowed = [...new Set(versions)].filter((v) => {
    if (!isSameLine(current, v)) return false;
    // Snapshots are also prereleases. Only check them separately when other prereleases are allowed.
    return allowPre ? allowSnapshot || !isSnapshot(v) : !isPrerelease(v);
  });
  const cutoff = opts.now.getTime() - opts.cooldownDays * DAY_MS;
  const passes = async (v: string) => {
    const date = await publishedAt(v);
    return !date || date.getTime() <= cutoff;
  };

  const upgrades: { version: string; level: Target }[] = [];
  for (const version of allowed) {
    const level = upgradeLevel(current, version);
    if (level) upgrades.push({ version, level });
  }
  upgrades.sort((a, b) => compareVersions(b.version, a.version));

  // Each upgrade satisfies its own target and every broader target. Check its date at most once.
  const result: Candidates = {};
  for (const { version, level } of upgrades) {
    if (result[level] || (opts.cooldownDays > 0 && !(await passes(version)))) continue;
    result.major ??= version;
    if (level !== 'major') result.minor ??= version;
    if (level === 'patch') {
      result.patch = version;
      break;
    }
  }

  if (opts.allowDowngrade && opts.cooldownDays > 0 && !result.major && !(await passes(current))) {
    const older = allowed.filter((v) => compareVersions(v, current) < 0).sort((a, b) => compareVersions(b, a));
    for (const version of older) {
      if (await passes(version)) {
        result.downgrade = version;
        break;
      }
    }
  }
  return result;
}

export function pick(c: Candidates, target: Target): string | undefined {
  if (target === 'major') return c.major ?? c.minor ?? c.patch;
  if (target === 'minor') return c.minor ?? c.patch;
  return c.patch;
}

export function intersectVersions(lists: string[][]): string[] {
  const [first, ...rest] = lists;
  if (!first) return [];
  const sets = rest.map((l) => new Set(l));
  return [...new Set(first)].filter((v) => sets.every((s) => s.has(v)));
}
