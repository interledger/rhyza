import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatSpcAmount } from '../../src/grant/spc';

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
