import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import {
  amountFromBigIntOfSize,
  amountToBigIntOfSize
} from '../../src/liquidity/utils';
import { LedgerPrecisionLossError } from '../../src/liquidity/errors';

test('PAL Ledger - amount conversion - from string to bigint', async () => {
  let resp = amountToBigIntOfSize('123', 2, 2);
  assert.equal(resp, 123n);
  resp = amountToBigIntOfSize('-123', 2, 2);
  assert.equal(resp, -123n);

  resp = amountToBigIntOfSize('123', 2, 4);
  assert.equal(resp, 12300n);
  resp = amountToBigIntOfSize('-123', 2, 4);
  assert.equal(resp, -12300n);

  resp = amountToBigIntOfSize('123', 2, 10);
  assert.equal(resp, 12300000000n);

  // An amount with fewer digits than its scale is a fraction of the unit:
  // '12' at scale 3 is 0.012.
  assert.equal(amountToBigIntOfSize('12', 3, 3), 12n);
  assert.equal(amountToBigIntOfSize('5', 2, 20), 5n * 10n ** 18n);
  assert.equal(amountToBigIntOfSize('34567000', 9, 20), 34567000n * 10n ** 11n);
  assert.equal(amountToBigIntOfSize('-1', 9, 9), -1n);

  try {
    assert.equal(amountToBigIntOfSize('123', 2, 1), 123n);
    assert.fail();
  } catch (e) {
    assert.ok(e instanceof LedgerPrecisionLossError);
  }

  try {
    assert.equal(amountToBigIntOfSize('123', 4, 2), 12300n);
    assert.fail();
  } catch (e) {
    assert.ok(e instanceof LedgerPrecisionLossError);
  }

  // '123' at scale 4 is 0.0123: same scale, unchanged.
  assert.equal(amountToBigIntOfSize('123', 4, 4), 123n);

  // An amount with no digits is not an amount, never 0.
  for (const empty of ['', ' ', '-']) {
    assert.throws(
      () => amountToBigIntOfSize(empty, 2, 20),
      /Invalid integer amount/
    );
  }

  try {
    assert.equal(amountToBigIntOfSize('12.34', 2, 2), 123n);
    assert.fail();
  } catch (e) {
    assert.ok(e instanceof Error);
  }

  try {
    assert.equal(amountToBigIntOfSize('a123', 2, 2), 123n);
    assert.fail();
  } catch (e) {
    assert.ok(e instanceof Error);
  }
});

test('PAL Ledger - amount conversion - from bigint to string', async () => {
  // same source and target scales
  let resp = amountFromBigIntOfSize(123n, 2, 2);
  assert.equal(resp, '123');
  resp = amountFromBigIntOfSize(-123n, 2, 2);
  assert.equal(resp, '-123');

  // source scale smaller than target scale
  resp = amountFromBigIntOfSize(123n, 2, 3);
  assert.equal(resp, '1230');
  resp = amountFromBigIntOfSize(-123n, 2, 3);
  assert.equal(resp, '-1230');

  resp = amountFromBigIntOfSize(10n, 2, 4);
  assert.equal(resp, '1000');
  resp = amountFromBigIntOfSize(-10n, 2, 4);
  assert.equal(resp, '-1000');

  // source scale bigger than target scale
  resp = amountFromBigIntOfSize(12300n, 4, 2);
  assert.equal(resp, '123');
  resp = amountFromBigIntOfSize(-12300n, 4, 2);
  assert.equal(resp, '-123');

  resp = amountFromBigIntOfSize(100n, 4, 2);
  assert.equal(resp, '1');
  resp = amountFromBigIntOfSize(-100n, 4, 2);
  assert.equal(resp, '-1');

  resp = amountFromBigIntOfSize(12300000000n, 10, 2);
  assert.equal(resp, '123');
  resp = amountFromBigIntOfSize(-12300000000n, 10, 2);
  assert.equal(resp, '-123');

  try {
    amountFromBigIntOfSize(12n, 2, 0);
    assert.fail();
  } catch (e) {
    assert.ok(e instanceof LedgerPrecisionLossError);
  }

  try {
    amountFromBigIntOfSize(10n, 4, 2);
    assert.fail();
  } catch (e) {
    assert.ok(e instanceof LedgerPrecisionLossError);
  }

  try {
    amountFromBigIntOfSize(-10n, 4, 2);
    assert.fail();
  } catch (e) {
    assert.ok(e instanceof LedgerPrecisionLossError);
  }

  try {
    amountFromBigIntOfSize(12300n, 4, 0);
    assert.fail();
  } catch (e) {
    assert.ok(e instanceof LedgerPrecisionLossError);
  }

  try {
    amountFromBigIntOfSize(12300000000n, 11, 2);
    assert.fail();
  } catch (e) {
    assert.ok(e instanceof LedgerPrecisionLossError);
  }
});
