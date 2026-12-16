import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  IPaymentSend,
  RETRY_BACKOFF_BASE_MS,
  RETRY_BACKOFF_MAX_MS,
  endSend,
  inFlightOf,
  isFullySent,
  limitPacketSize,
  nextPacket,
  recordPacketEnded,
  recordPacketFulfilled,
  recordPacketRetried,
  recordPacketSent,
  retryBackoffMs
} from '../../src/send';

function send(overrides: Partial<IPaymentSend> = {}): IPaymentSend {
  return {
    paymentId: 'pay-1',
    paymentIntentId: 'intent-1',
    peerId: 'peer-1',
    requestId: 'req-1',
    destinationIlpAddress: 'test.das.node.token',
    assetCode: 'USD',
    assetScale: 9,
    amount: '350',
    sentAmount: '0',
    deliveredAmount: '0',
    sequence: 0,
    inFlight: [],
    sharedSecret: 'secret',
    expiresAt: new Date(Date.now() + 30_000),
    state: 'SENDING',
    ...overrides
  };
}

function sentPacket(n: number, amount = '1') {
  return {
    packetId: `packet-${n}`,
    amount,
    executionCondition: 'condition',
    data: 'data'
  };
}

// Sends packets until `maxInFlight` are in flight or nothing is left.
function fill(current: IPaymentSend, maxInFlight: number): IPaymentSend {
  for (
    let packet = nextPacket(current, maxInFlight);
    packet;
    packet = nextPacket(current, maxInFlight)
  ) {
    current = recordPacketSent(
      current,
      packet,
      sentPacket(packet.sequence, packet.amount.toString())
    );
  }
  return current;
}

// RZB-2: the packetizing sender's arithmetic.
describe('the next packet of a payment', () => {
  it('is all of the payment while no peer has limited packets', () => {
    assert.deepEqual(nextPacket(send()), {
      amount: 350n,
      minDestinationAmount: 350n,
      sequence: 1
    });
  });

  it('is at most the limit an F08 set, and the rest at the end', () => {
    const limited = limitPacketSize(
      recordPacketSent(send(), nextPacket(send())!, sentPacket(1, '350')),
      'packet-1',
      350n,
      100n
    );
    assert.equal(nextPacket(limited)?.amount, 100n);
    const nearlyDone = { ...limited, sentAmount: '300' };
    assert.equal(nextPacket(nearlyDone)?.amount, 50n);
  });

  it('is nothing once all of the payment is sent', () => {
    assert.equal(nextPacket(send({ sentAmount: '350' })), undefined);
  });

  it('asks for its share of the quote, rounded down', () => {
    const quoted = send({
      amount: '3',
      minDestinationAmount: '10',
      maxPacketAmount: '1'
    });
    assert.equal(nextPacket(quoted)?.minDestinationAmount, 3n);
  });

  it('takes the next STREAM sequence', () => {
    let current = send({ maxPacketAmount: '1' });
    for (const expected of [1, 2, 3]) {
      const packet = nextPacket(current, 10)!;
      assert.equal(packet.sequence, expected);
      current = recordPacketSent(current, packet, sentPacket(expected));
    }
  });

  it('keeps the packet in flight, and drops it when the send ends', () => {
    const sending = recordPacketSent(
      send(),
      nextPacket(send())!,
      sentPacket(1)
    );
    assert.deepEqual(
      inFlightOf(sending)?.map((p) => p.packetId),
      ['packet-1']
    );
    assert.deepEqual(endSend(sending, 'FAILED').inFlight, []);
  });
});

// RZB-2: at most a configured number of packets in flight.
describe('packets in flight', () => {
  it('stop at the limit, and the next leaves when one is answered', () => {
    const sending = fill(send({ maxPacketAmount: '50' }), 4);
    assert.equal(inFlightOf(sending)?.length, 4);
    assert.equal(nextPacket(sending, 4), undefined);

    const fulfilled = recordPacketFulfilled(sending, 'packet-1', 50n, 50n);
    assert.equal(nextPacket(fulfilled, 4)?.amount, 50n);
  });

  it('never take more than what is left of the payment', () => {
    // 350 in packets of 100: 100, 100, 100 and 50, then nothing.
    const sending = fill(send({ maxPacketAmount: '100' }), 10);
    assert.deepEqual(
      inFlightOf(sending)?.map((p) => p.amount),
      ['100', '100', '100', '50']
    );
    assert.equal(nextPacket(sending, 10), undefined);
    assert.equal(isFullySent(sending), false, 'in flight is not sent');
  });

  it('read a send saved with one current packet as that packet', () => {
    const legacy = send({ inFlight: undefined, currentPacket: sentPacket(1) });
    assert.deepEqual(
      inFlightOf(legacy)?.map((p) => p.packetId),
      ['packet-1']
    );
    assert.equal(inFlightOf(send({ inFlight: undefined })), undefined);
  });
});

// RZB-2: a temporary error or a timeout backs off and goes again.
describe('a packet that is retried', () => {
  it('goes back to be sent again, after a backoff that doubles', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    const sending = fill(send(), 1);
    const once = recordPacketRetried(sending, 'packet-1', now);
    assert.deepEqual(once.inFlight, []);
    assert.equal(once.failuresInARow, 1);
    assert.equal(
      new Date(once.retryAt!).getTime(),
      now.getTime() + RETRY_BACKOFF_BASE_MS
    );
    // All of it is still to send.
    assert.equal(nextPacket(once)?.amount, 350n);

    const twice = recordPacketRetried(fill(once, 1), 'packet-2', now);
    assert.equal(twice.failuresInARow, 2);
    assert.equal(
      new Date(twice.retryAt!).getTime(),
      now.getTime() + 2 * RETRY_BACKOFF_BASE_MS
    );
  });

  it('backs off at most the maximum', () => {
    assert.equal(retryBackoffMs(1), RETRY_BACKOFF_BASE_MS);
    assert.equal(retryBackoffMs(100), RETRY_BACKOFF_MAX_MS);
  });

  it('stops backing off once a packet is fulfilled', () => {
    const now = new Date();
    const sending = fill(send({ maxPacketAmount: '100' }), 2);
    const retried = recordPacketRetried(sending, 'packet-1', now);
    const fulfilled = recordPacketFulfilled(retried, 'packet-2', 100n, 100n);
    assert.equal(fulfilled.failuresInARow, 0);
    assert.equal(fulfilled.retryAt, undefined);
  });
});

describe('an F08 for a packet in flight', () => {
  it('counts only when the packet was sized within the limit known', () => {
    // Four packets of 100 in flight; the first F08 names 50. The other three
    // were sized before anyone knew, so their F08s say nothing new.
    let sending = fill(send({ amount: '400', maxPacketAmount: '100' }), 4);
    sending = limitPacketSize(sending, 'packet-1', 100n, 50n);
    assert.equal(sending.resentAfterF08, 1);
    sending = limitPacketSize(sending, 'packet-2', 100n, 50n);
    sending = limitPacketSize(sending, 'packet-3', 100n, 50n);
    assert.equal(sending.resentAfterF08, 1);
    // A packet of 50 refused again does count.
    sending = fill(sending, 4);
    const fifty = inFlightOf(sending)!.find((p) => p.amount === '50')!;
    sending = limitPacketSize(sending, fifty.packetId, 50n, 40n);
    assert.equal(sending.resentAfterF08, 2);
  });

  it('never raises the packet limit', () => {
    const limited = limitPacketSize(
      limitPacketSize(send(), 'none', 350n, 50n),
      'none',
      50n,
      80n
    );
    assert.equal(limited.maxPacketAmount, '50');
  });
});

describe('a final error', () => {
  it('ends the send, keeping the first error, and sends nothing new', () => {
    const sending = fill(send({ maxPacketAmount: '100' }), 3);
    const ended = recordPacketEnded(sending, 'packet-1', {
      failedAt: 'first',
      reason: 'REJECTED',
      rejectCode: 'F02'
    });
    const again = recordPacketEnded(ended, 'packet-2', {
      failedAt: 'second',
      reason: 'REJECTED',
      rejectCode: 'F06'
    });
    assert.equal(again.ending?.rejectCode, 'F02');
    assert.deepEqual(
      inFlightOf(again)?.map((p) => p.packetId),
      ['packet-3']
    );
  });
});

describe('a payment send', () => {
  it('adds up what fulfilled packets sent and delivered', () => {
    const once = recordPacketFulfilled(send(), 'packet-1', 100n, 95n);
    const twice = recordPacketFulfilled(once, 'packet-2', 100n, undefined);
    assert.equal(twice.sentAmount, '200');
    assert.equal(twice.deliveredAmount, '95');
  });

  it('drops its STREAM secret when it ends', () => {
    const ended = endSend(send(), 'FAILED');
    assert.equal(ended.state, 'FAILED');
    assert.equal(ended.sharedSecret, undefined);
  });
});
