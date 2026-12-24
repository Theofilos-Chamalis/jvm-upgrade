import type { Edit } from './apply.js';
import { fetchGradleChecksum } from './repos.js';
import type { Choice, Row } from './rows.js';
import type { Http } from './types.js';

/** Turns the chosen upgrades into file edits. A pinned Gradle wrapper checksum is updated along with its version. */
export async function planEdits(http: Http, chosen: [Row, Choice][]): Promise<Edit[]> {
  const edits = await Promise.all(
    chosen.map(async ([row, choice]) => {
      const rowEdits: Edit[] = [{ location: row.location!, from: row.current, to: choice.version }];
      const checksum = row.deps[0]!.checksum;
      if (checksum) {
        const to = await fetchGradleChecksum(http, choice.version, checksum.distribution);
        rowEdits.push({ location: checksum.location, from: checksum.value, to });
      }
      return rowEdits;
    }),
  );
  return edits.flat();
}
