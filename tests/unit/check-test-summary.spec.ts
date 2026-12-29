/**
 * The test numbers `scripts/check.mjs` reports for a green run.
 *
 * A skipped test is not a passed one. The report used to name only the passed tests, so a suite that
 * skipped some of them looked exactly like one that ran them all.
 */
import { describe, expect, it } from 'vitest';

import { parseVitest, testCountText } from '../../scripts/check.mjs';

const plain = (text: string) => text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');

describe('check.mjs test summary', () => {
  it('sums the skipped tests of every vitest run of the step', () => {
    const out = [
      ' Test Files  28 passed (28)',
      '      Tests  569 passed | 1 skipped (570)',
      ' Test Files  17 passed | 1 skipped (18)',
      '      Tests  151 passed | 2 skipped (153)',
    ].join('\n');

    expect(parseVitest(out)).toEqual({ failed: 0, files: 45, passed: 720, skipped: 3 });
  });

  it('counts the skipped tests next to failed ones and in a run that skips everything', () => {
    const out = ['      Tests  1 failed | 4 passed | 2 skipped (7)', '      Tests  3 skipped (3)'].join('\n');

    expect(parseVitest(out)).toEqual({ failed: 1, files: null, passed: 4, skipped: 5 });
  });

  it('does not take skipped test files for skipped tests', () => {
    const out = [' Test Files  1 passed | 1 skipped (2)', '      Tests  4 passed (4)'].join('\n');

    expect(parseVitest(out)?.skipped).toBe(0);
  });

  it('counts a skipped file once, not again in the line vitest prints for the file', () => {
    const out = [
      ' ↓ tests/postgres-roles.e2e-spec.ts (2 tests | 2 skipped)',
      '      Tests  150 passed | 2 skipped (152)',
    ].join('\n');

    expect(parseVitest(out)?.skipped).toBe(2);
  });

  it('names the skipped tests in the report, and only when there are any', () => {
    expect(plain(testCountText({ passed: 720, skipped: 3 }))).toBe('720 passed · 3 skipped');
    expect(plain(testCountText({ passed: 720, skipped: 0 }))).toBe('720 passed');
  });
});
