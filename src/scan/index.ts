import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { Dependency, ScanResult } from '../types.js';
import { BUILD_FILES, scanGradle, type GradleBuild } from './gradle.js';
import { scanMaven } from './maven.js';

const SKIP_DIRS = new Set(['build', 'node_modules', 'target', 'out', 'bin', 'intermediates']);
const SETTINGS = new Set(['settings.gradle', 'settings.gradle.kts']);
const BUILD_SRC = 'buildSrc';
const SOURCE_ROOTS = ['kotlin', 'java', 'groovy'];
const SCRIPT_RE = /\.gradle(?:\.kts)?$/;
const SOURCE_RE = /\.(?:kt|java|groovy)$/;
// Modules that apply these plugins hold build logic, and their sources can declare dependencies.
const BUILD_LOGIC_RE =
  /`(?:kotlin-dsl|groovy-gradle-plugin)`|\bid\s*\(?\s*["'](?:org\.gradle\.kotlin\.kotlin-dsl|groovy-gradle-plugin)["']/;

const isBuildFile = (name: string) => SETTINGS.has(name) || BUILD_FILES.has(name) || name === 'pom.xml';

// Symlinked directories are not followed (Dirent.isDirectory() is false for them), so link loops cannot recurse.
async function walk(dir: string, files: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  // A module's src/ holds sources and test fixtures (src/it, src/test/resources), never real modules.
  // Only the main sources of build logic are read.
  const moduleFiles = entries.filter((e) => !e.isDirectory() && isBuildFile(e.name)).map((e) => join(dir, e.name));
  const isModule = moduleFiles.length > 0 || basename(dir) === BUILD_SRC;
  await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        const skip = entry.name.startsWith('.') || SKIP_DIRS.has(entry.name) || (isModule && entry.name === 'src');
        if (!skip) await walk(path, files);
        else if (isModule && entry.name === 'src' && (await isBuildLogic(dir, moduleFiles))) {
          await Promise.all(SOURCE_ROOTS.map((root) => walkSources(join(path, 'main', root), files)));
        }
      } else if (isBuildFile(entry.name) || SCRIPT_RE.test(entry.name)) {
        files.push(path);
      }
    }),
  );
}

async function isBuildLogic(dir: string, moduleFiles: string[]): Promise<boolean> {
  if (basename(dir) === BUILD_SRC) return true;
  const contents = await Promise.all(moduleFiles.map((f) => readFile(f, 'utf8').catch(() => '')));
  return contents.some((c) => BUILD_LOGIC_RE.test(c));
}

async function walkSources(dir: string, files: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walkSources(path, files);
      else if (SCRIPT_RE.test(entry.name) || SOURCE_RE.test(entry.name)) files.push(path);
    }),
  );
}

function nearestBuild(dir: string, builds: Map<string, GradleBuild>): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    if (builds.has(d)) return d;
    if (dirname(d) === d) return undefined;
  }
}

/** The build whose dependencies a script plugin or source declares. Gradle runs buildSrc for the build around it. */
function declaringBuild(file: string, builds: Map<string, GradleBuild>): GradleBuild | undefined {
  const buildSrc = file.lastIndexOf(`${sep}${BUILD_SRC}${sep}`);
  const root = (buildSrc >= 0 ? nearestBuild(file.slice(0, buildSrc), builds) : undefined) ?? nearestBuild(dirname(file), builds);
  return root === undefined ? undefined : builds.get(root);
}

function depth(path: string): number {
  return path.split(sep).length;
}

export function groupGradleBuilds(files: string[]): Map<string, GradleBuild> {
  const builds = new Map<string, GradleBuild>();
  for (const file of files.filter((f) => SETTINGS.has(basename(f)))) {
    builds.set(dirname(file), { root: dirname(file), settings: file, buildFiles: [], sourceFiles: [] });
  }
  const buildFiles = files.filter((f) => BUILD_FILES.has(basename(f))).sort((a, b) => depth(a) - depth(b));
  for (const file of buildFiles) {
    const dir = dirname(file);
    const owner = nearestBuild(dir, builds);
    const root = owner && basename(dir) !== BUILD_SRC ? owner : dir;
    if (!builds.has(root)) builds.set(root, { root, buildFiles: [], sourceFiles: [] });
    builds.get(root)!.buildFiles.push(file);
  }
  for (const file of files) {
    const name = basename(file);
    if (SETTINGS.has(name) || BUILD_FILES.has(name)) continue;
    if (SCRIPT_RE.test(name)) declaringBuild(file, builds)?.buildFiles.push(file);
    else if (SOURCE_RE.test(name)) declaringBuild(file, builds)?.sourceFiles.push(file);
  }
  return builds;
}

function dedupe(deps: Dependency[]): Dependency[] {
  const seen = new Map<string, Dependency>();
  for (const dep of deps) {
    const where = dep.location ? `${dep.location.file}:${dep.location.start}` : `${dep.file}:${dep.version}`;
    const key = `${dep.kind}|${dep.group}|${dep.artifact}|${where}`;
    if (!seen.has(key)) seen.set(key, dep);
  }
  return [...seen.values()];
}

export async function scanProject(root: string): Promise<ScanResult> {
  const files: string[] = [];
  await walk(resolve(root), files);
  files.sort();
  const builds = groupGradleBuilds(files);
  const results = await Promise.all([
    ...[...builds.values()].map((build) => scanGradle(build, builds)),
    scanMaven(files.filter((f) => basename(f) === 'pom.xml')),
  ]);
  return {
    dependencies: dedupe(results.flatMap((r) => r.dependencies)),
    warnings: [...new Set(results.flatMap((r) => r.warnings))],
  };
}
