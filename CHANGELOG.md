# Changelog

## [0.4.2]

### Fixed
- JitPack often answers 401 instead of 404 for a library it does not know. This is no longer shown as an error when another repository has the library, and `com.github.*` libraries now fall back to GitHub tags in this case too.

## [0.4.1]

### Changed
- Faster first runs with fewer requests. Files that the Gradle Plugin Portal redirects to Maven Central are downloaded once, and Google's group index avoids unnecessary requests. We check Google directly if the index is unreadable or no other repository has versions.
- 16 parallel requests by default, up from 8. Use `--concurrency` to change it.
- Valid publish dates used by `--cooldown` are cached for an hour. Missing dates are checked again on the next run.
- Less CPU time for reading build files and selecting upgrades. Cache cleanup runs in bounded batches.

### Fixed
- Automatic cleanup and `--clear-cache` only remove files matching the cache naming scheme, so unrelated files in a custom cache directory are preserved.
- A cache file that cannot be deleted no longer stops the cleanup or crashes the run.

## [0.4.0]

### Added
- Dependencies and version constants in `buildSrc` and included build logic (`Versions.okhttp` in Kotlin, Java or Groovy sources).
- Dependencies in convention plugins and in script plugins such as `gradle/deps.gradle`.

### Changed
- `--error-on-outdated` exits with code 4 when nothing is outdated but some dependencies could not be checked. It used to exit with 0.

### Fixed
- Guava `-android` was upgraded to `-jre`, and mssql-jdbc `.jre8` to `.jre11`. The platform now stays the same.
- Old releases named by date were seen as the newest version, for example commons-collections `20040616` and dom4j `20040902.021138`.
- Upgrading the Gradle wrapper left the old `distributionSha256Sum`, which broke the next download.
- A failing repository made up-to-date dependencies count as failed, even when another repository had them.
- Editing a file that is not UTF-8 damaged its special characters. Such files are now refused and nothing is written.

## [0.3.1]

This is the first npm release with the 0.3.0 changes (0.3.0 was never published to npm):
- `-l, --changelog` prints one link per upgrade.
- `--changelog-latest` prints the release notes of the new version only.
- `--changelog-diff` prints the release notes of every version between the old and the new one.
- Release notes are cleaned up and styled for the terminal.

### Changed
- CI and release workflows use `actions/checkout@v7`, `actions/setup-node@v7` and the latest npm.
- CI tests on Node.js 22, 24 and 26. Releases are built with Node.js 26.
- The release job no longer uses the npm cache.

## [0.3.0]

### Added
- `--changelog-latest` prints the release notes of the new version only.
- `--changelog-diff` prints the release notes of every version between the old and the new one.

### Changed
- `-l, --changelog` now prints one link per upgrade, which keeps the output short.
- Release notes are easier to read: styled headings, bullets and code, no HTML or markdown noise, short `#123` and commit links, no Renovate/Dependabot bumps, and at most 40 lines per version.

## [0.2.0]

### Added
- Changelogs for the Gradle wrapper, read from the `gradle/gradle` GitHub releases.
- Release notes links for Google Play services and Firebase, which have no public source.
- Changelogs for projects whose tags drop the major version, such as protobuf-java (`4.36.2` is tag `v36.2`).
- Groovy map versions (`ext.versions = [compose: '1.6.8']`, `$versions.compose`), `kotlin("stdlib", kotlinVersion)`, and `rootProject.extra["x"]` / `property("x")` references.
- GitHub releases are made automatically from this file when a version tag is pushed.

### Changed
- Needs Node.js 22.13 or newer (Node 20 is end of life).
- The result table goes to stdout, so it can be piped or saved to a file. Progress and warnings stay on stderr.
- Prerelease notes are skipped unless you upgrade to a prerelease.
- `--error-on-outdated` only fails when an upgrade is allowed by `--target`.

### Fixed
- Credentials for `https://host/maven` were also sent to `https://host/maven-other/`.
- A proxy answering with an HTML page made dependencies look up to date. It is now reported as an error.
- Cooldown now works for `mavenLocal()` and other `file://` repositories.
- Failed (5xx, 429) responses were kept for the whole run and never retried.
- JitPack multi-module groups (`com.github.Owner.Repo:Module`) now find their tags.
- Strings like `"jdbc:h2:mem:test"` or `"12:30:00"` were read as dependencies.
- Test projects under `src/` (for example `src/it/*/pom.xml`) were scanned as real projects.
- Dependencies inside a Maven `<plugin>` now use the plugin repositories.
- A TOML table header with no closing `]` made the scanner hang.
- Upgrading a symlinked build file replaced the link with a normal file.
- One failed lookup could stop the whole run.

## [0.1.0]

- First release.
