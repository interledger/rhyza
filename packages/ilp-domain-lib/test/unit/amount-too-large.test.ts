import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  amountWithinLimit,
  decodeAmountTooLargeData
} from '../../src/packet/amount-too-large';

function f08Data(received: bigint, maximum: bigint): Buffer {
  const data = Buffer.alloc(16);
  data.writeBigUInt64BE(received, 0);
  data.writeBigUInt64BE(maximum, 8);
  return data;
}

describe('the data of an F08 (RFC 27)', () => {
  it('reads the amount received and the most the connector takes', () => {
    assert.deepEqual(
      decodeAmountTooLargeData(f08Data(1_000_000_000n, 100_000_000n)),
      { receivedAmount: 1_000_000_000n, maximumAmount: 100_000_000n }
    );
  });

  it('reads amounts past 2^53 exactly', () => {
    const big = 2n ** 64n - 1n;
    assert.deepEqual(decodeAmountTooLargeData(f08Data(big, big - 1n)), {
      receivedAmount: big,
      maximumAmount: big - 1n
    });
  });

  it('reads nothing from data shorter than two amounts', () => {
    assert.equal(decodeAmountTooLargeData(Buffer.alloc(15)), undefined);
    assert.equal(decodeAmountTooLargeData(Buffer.alloc(0)), undefined);
  });
});

describe('the amount to send instead', () => {
  it('scales what was sent by the limit, in the units of whoever refused', () => {
    // $1 at scale 9, refused by a connector that counts at scale 9 and takes $0.10.
    assert.equal(
      amountWithinLimit(1_000_000_000n, {
        receivedAmount: 1_000_000_000n,
        maximumAmount: 100_000_000n
      }),
      100_000_000n
    );
    // 100 of ours arrived as 1000 of theirs, and they take at most 100.
    assert.equal(
      amountWithinLimit(100n, { receivedAmount: 1000n, maximumAmount: 100n }),
      10n
    );
  });

  it('rounds down, so the next amount stays within the limit', () => {
    assert.equal(
      amountWithinLimit(100n, { receivedAmount: 3n, maximumAmount: 1n }),
      33n
    );
  });

  it('gives nothing when the F08 names no smaller amount', () => {
    for (const limit of [
      { receivedAmount: 100n, maximumAmount: 100n },
      { receivedAmount: 100n, maximumAmount: 200n },
      { receivedAmount: 0n, maximumAmount: 0n },
      { receivedAmount: 1000n, maximumAmount: 1n }
    ]) {
      assert.equal(amountWithinLimit(100n, limit), undefined);
    }
  });
});
