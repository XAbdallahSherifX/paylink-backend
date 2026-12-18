import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

interface JournalEntry {
  readonly idx: number;
  readonly version: string;
  readonly when: number;
  readonly tag: string;
  readonly breakpoints: boolean;
}

interface DrizzleJournal {
  readonly version: string;
  readonly dialect: string;
  readonly entries: readonly JournalEntry[];
}

const EXPECTED_HISTORICAL_ENTRIES: ReadonlyArray<{
  readonly idx: number;
  readonly when: number;
  readonly tag: string;
}> = [
  { idx: 0, when: 1796675520169, tag: '0000_volatile_zarda' },
  { idx: 1, when: 1796675531785, tag: '0001_append_only_triggers' },
  {
    idx: 2,
    when: 1797433577730,
    tag: '0002_platform_fee_account_and_email_ci_unique',
  },
  { idx: 3, when: 1797465282731, tag: '0003_milky_magik' },
  { idx: 4, when: 1797486160619, tag: '0004_sudden_black_cat' },
  {
    idx: 5,
    when: 1797635600000,
    tag: '0005_notifications_delivery_tracking',
  },
  {
    idx: 6,
    when: 1797552301895,
    tag: '0006_reconciliation_status_and_details',
  },
];

describe('Drizzle migration journal integrity guard', () => {
  it('preserves immutable historical entries 0000-0006 and enforces monotonic non-future timestamps for idx >= 7', () => {
    const journalPath = path.resolve(
      import.meta.dirname,
      '../../../drizzle/meta/_journal.json',
    );
    const parsed = JSON.parse(
      readFileSync(journalPath, 'utf8'),
    ) as DrizzleJournal;

    expect(parsed.entries.length).toBeGreaterThanOrEqual(
      EXPECTED_HISTORICAL_ENTRIES.length,
    );

    for (const expected of EXPECTED_HISTORICAL_ENTRIES) {
      const actual = parsed.entries[expected.idx];
      expect(
        actual,
        `Missing historical journal entry at idx=${expected.idx} (${expected.tag})`,
      ).toBeDefined();
      expect(
        actual.idx,
        `Unexpected idx at historical position ${expected.idx}`,
      ).toBe(expected.idx);
      expect(
        actual.tag,
        `Historical migration tag at idx=${expected.idx} was modified`,
      ).toBe(expected.tag);
      expect(
        actual.when,
        `Historical migration timestamp at idx=${expected.idx} (${expected.tag}) was modified`,
      ).toBe(expected.when);
    }

    let maxPrecedingWhen = parsed.entries
      .slice(0, EXPECTED_HISTORICAL_ENTRIES.length)
      .reduce((max, entry) => Math.max(max, entry.when), 0);

    const nowMs = Date.now();
    for (let i = EXPECTED_HISTORICAL_ENTRIES.length; i < parsed.entries.length; i += 1) {
      const entry = parsed.entries[i];
      expect(
        entry.idx,
        `Non-sequential journal idx=${entry.idx} at position ${i} (${entry.tag})`,
      ).toBe(i);
      expect(
        entry.when,
        `Non-monotonic timestamp at idx=${entry.idx} (${entry.tag}): when=${entry.when} <= maxPrecedingWhen=${maxPrecedingWhen}`,
      ).toBeGreaterThan(maxPrecedingWhen);
      expect(
        entry.when,
        `Future timestamp detected at idx=${entry.idx} (${entry.tag}): when=${entry.when} > now=${nowMs}`,
      ).toBeLessThanOrEqual(nowMs);
      maxPrecedingWhen = entry.when;
    }
  });
});
