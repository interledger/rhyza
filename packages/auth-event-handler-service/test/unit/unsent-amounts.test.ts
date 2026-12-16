import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { unsentAmounts } from '../../src/event-handler';

// RZB-2: a payment that failed after sending part of its amount gives back
// only the rest of its grant.
describe('what a failed payment gives back to its grant', () => {
  it('gives back all of it when nothing was sent', () => {
    assert.deepEqual(
      unsentAmounts({
        debitAmount: '50',
        receiveAmount: '500',
        sentAmount: '0'
      }),
      { debitAmount: '50', receiveAmount: '500' }
    );
  });

  it('gives back the part not sent, and the receive amount in proportion', () => {
    assert.deepEqual(
      unsentAmounts({
        debitAmount: '50',
        receiveAmount: '500',
        sentAmount: '20'
      }),
      { debitAmount: '30', receiveAmount: '300' }
    );
  });

  it('rounds the receive amount down', () => {
    assert.deepEqual(
      unsentAmounts({ debitAmount: '3', receiveAmount: '10', sentAmount: '1' }),
      { debitAmount: '2', receiveAmount: '6' }
    );
  });

  it('gives back nothing when all of it was sent', () => {
    assert.deepEqual(
      unsentAmounts({
        debitAmount: '50',
        receiveAmount: '500',
        sentAmount: '50'
      }),
      { debitAmount: '0', receiveAmount: '0' }
    );
  });

  it('keeps a payment without a receive amount without one', () => {
    assert.deepEqual(
      unsentAmounts({
        debitAmount: '50',
        receiveAmount: null,
        sentAmount: '10'
      }),
      { debitAmount: '40', receiveAmount: undefined }
    );
  });

  it('gives back what it can when there is no sent amount', () => {
    assert.deepEqual(
      unsentAmounts({
        debitAmount: '50',
        receiveAmount: '500',
        sentAmount: null
      }),
      { debitAmount: '50', receiveAmount: '500' }
    );
  });
});
