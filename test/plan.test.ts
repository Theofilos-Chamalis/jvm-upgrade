import { describe, expect, it } from 'vitest';
import { planEdits } from '../src/plan.js';
import type { Row } from '../src/rows.js';
import type { Http } from '../src/types.js';

const file = '/p/gradle/wrapper/gradle-wrapper.properties';
const location = { file, start: 100, end: 103 };
const checksum = { value: 'a'.repeat(64), location: { file, start: 22, end: 86 }, distribution: 'all' as const };
const row = (pinned: boolean): Row => ({
  name: 'gradle (wrapper)',
  deps: [{ group: 'org.gradle', artifact: 'gradle', kind: 'gradle', version: '8.7', file, repositories: [], ...(pinned && { checksum }) }],
  current: '8.7',
  location,
  choices: [],
  repoOf: new Map(),
  errors: [],
  unchecked: false,
});
const choice = { level: 'major' as const, version: '9.0' };
const http = (status: number, body: string): Http => ({
  get: async (url) => {
    expect(url).toBe('https://services.gradle.org/distributions/gradle-9.0-all.zip.sha256');
    return { status, headers: {}, body };
  },
  head: async () => ({ status: 404, headers: {}, body: '' }),
});

describe('planEdits', () => {
  it('updates a pinned wrapper checksum along with the version', async () => {
    const to = 'b'.repeat(64);
    expect(await planEdits(http(200, `${to}\n`), [[row(true), choice]])).toEqual([
      { location, from: '8.7', to: '9.0' },
      { location: checksum.location, from: checksum.value, to },
    ]);
  });

  it('edits only the version when no checksum is pinned', async () => {
    expect(await planEdits(http(500, ''), [[row(false), choice]])).toEqual([{ location, from: '8.7', to: '9.0' }]);
  });

  it('fails when the checksum is not available', async () => {
    await expect(planEdits(http(200, '<html>'), [[row(true), choice]])).rejects.toThrow(/no checksum/);
    await expect(planEdits(http(404, ''), [[row(true), choice]])).rejects.toThrow(/HTTP 404/);
  });
});
