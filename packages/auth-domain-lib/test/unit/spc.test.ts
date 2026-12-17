import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeSpcInterval, formatSpcAmount } from '../../src/grant/spc';

describe('formatSpcAmount', () => {
  const cases: [bigint | string, number, string][] = [
    [500n, 2, '5.00'],
    ['500', 2, '5.00'],
    [5n, 2, '0.05'],
    [123456789n, 9, '0.123456789'],
    [500n, 0, '500']
  ];

  for (const [value, scale, expected] of cases) {
    it(`formats ${value} with scale ${scale} as ${expected}`, () => {
      assert.equal(formatSpcAmount(value, scale), expected);
    });
  }
});

describe('describeSpcInterval', () => {
  const cases: [string, string | undefined][] = [
    ['R12/2026-01-01T00:00:00Z/P1M', 'per month, 12 times'],
    ['R1/2026-01-01T00:00:00Z/P1Y', 'per year, once'],
    ['R/2026-01-01T00:00:00Z/P2W', 'every 2 weeks'],
    ['R-1/2026-01-01T00:00:00Z/P1D', 'per day'],
    ['R3/P1D/2026-01-01T00:00:00Z', 'per day, 3 times'],
    ['R/2026-01-01T00:00:00Z/PT12H', 'every 12 hours'],
    ['R/2026-01-01T00:00:00Z/P1M2D', undefined],
    ['R/2026-01-01T00:00:00Z/P0D', undefined],
    ['R/2026-01-01T00:00:00Z/2026-02-01T00:00:00Z', undefined],
    ['2026-01-01T00:00:00Z/P1M', undefined]
  ];

  for (const [interval, expected] of cases) {
    it(`describes ${interval} as ${expected}`, () => {
      assert.equal(describeSpcInterval(interval), expected);
    });
  }
});
