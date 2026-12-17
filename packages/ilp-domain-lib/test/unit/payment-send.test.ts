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
  receiverIsFull,
  recordPacketEnded,
  recordPacketFulfilled,
  recordPacketRetried,
  recordPacketSent,
  recordRefusedForRoom,
  recordReply,
  refusedForRoom,
  refusedForRoomInFlight,
  retryBackoffMs,
  LOST_PACKET_GRACE_MS,
  packetExpiry,
  wakeAtOf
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

    // The next round, once the backoff ended.
    const later = new Date(now.getTime() + RETRY_BACKOFF_BASE_MS);
    const resumed = { ...once };
    delete resumed.retryAt;
    const twice = recordPacketRetried(fill(resumed, 1), 'packet-2', later);
    assert.equal(twice.failuresInARow, 2);
    assert.equal(
      new Date(twice.retryAt!).getTime(),
      later.getTime() + 2 * RETRY_BACKOFF_BASE_MS
    );
  });

  it('counts the packets in flight that fail together as one round', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    const sending = fill(send({ maxPacketAmount: '50' }), 4);
    let retried = sending;
    for (let n = 1; n <= 4; n++) {
      retried = recordPacketRetried(
        retried,
        `packet-${n}`,
        new Date(now.getTime() + n * 10)
      );
    }
    assert.deepEqual(retried.inFlight, []);
    assert.equal(retried.failuresInARow, 1);
    assert.equal(
      new Date(retried.retryAt!).getTime(),
      now.getTime() + 10 + RETRY_BACKOFF_BASE_MS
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
  it('stops a backoff, since nothing more leaves', () => {
    const now = new Date();
    const sending = fill(send({ maxPacketAmount: '100' }), 2);
    const retried = recordPacketRetried(sending, 'packet-1', now);
    assert.ok(retried.retryAt);
    const ended = recordPacketEnded(retried, 'packet-2', {
      failedAt: now.toISOString(),
      reason: 'REJECTED',
      rejectCode: 'F02'
    });
    assert.equal(ended.retryAt, undefined);
  });

  it('is not followed by a backoff when another packet then times out', () => {
    const now = new Date();
    const sending = fill(send({ maxPacketAmount: '100' }), 2);
    const ended = recordPacketEnded(sending, 'packet-1', {
      failedAt: now.toISOString(),
      reason: 'REJECTED',
      rejectCode: 'F02'
    });
    const retried = recordPacketRetried(ended, 'packet-2', now);
    assert.equal(retried.retryAt, undefined);
    assert.equal(retried.failuresInARow, undefined);
    assert.deepEqual(inFlightOf(retried), []);
  });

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

// RZB-2, RZB-3: the receiver's room, Receive Max less Total Received, in
// its units, converted to the sender's at the rate the latest reply showed.
describe("a payment send and the receiver's room", () => {
  const room = (receiveMax: string, totalReceived: string) => ({
    receiveMax,
    totalReceived
  });

  it('sends as before until a reply reports a room', () => {
    assert.equal(nextPacket(send())?.amount, 350n);
    assert.equal(receiverIsFull(send()), false);
  });

  it('caps a packet at the room, at the rate the reply showed', () => {
    // 100 arrived as 50: 80 arrives as 40. So would 81, but the sender would
    // pay the odd unit for nothing.
    const replied = recordReply(send(), 100n, {
      prepareAmount: '50',
      ...room('90', '50')
    });
    assert.equal(nextPacket(replied)?.amount, 80n);
  });

  it('offers the least that fills the room when the units do not divide', () => {
    // 3 arrived as 2: 4 of room takes 6, and 5 takes 8, which arrives as 5.
    const rate = { prepareAmount: '2' };
    const even = recordReply(send(), 3n, { ...rate, ...room('4', '0') });
    assert.equal(nextPacket(even)?.amount, 6n);
    const odd = recordReply(send(), 3n, { ...rate, ...room('5', '0') });
    assert.equal(nextPacket(odd)?.amount, 8n);
  });

  it('is full with no room, when one unit of the receiver is many of the sender', () => {
    // Scale 9 to scale 2: up to 9999999 would arrive as 0.
    const replied = recordReply(send({ amount: '50000000' }), 20_000_000n, {
      prepareAmount: '2',
      ...room('2', '2')
    });
    assert.equal(receiverIsFull(replied), true);
    assert.equal(nextPacket(replied)?.amount, 0n);
  });

  it('is full with no room, even before a reply shows a rate', () => {
    assert.equal(
      receiverIsFull(recordReply(send(), 10n, room('5', '5'))),
      true
    );
    const nothingArrived = recordReply(send(), 10n, {
      prepareAmount: '0',
      ...room('5', '5')
    });
    assert.equal(receiverIsFull(nothingArrived), true);
  });

  it('converts the room to the most that arrives within it, never less', () => {
    // 10 arrived as 20; 7 of room: 3 arrives as 6, 4 as 8.
    const replied = recordReply(send(), 10n, {
      prepareAmount: '20',
      ...room('7', '0')
    });
    assert.equal(nextPacket(replied)?.amount, 3n);
  });

  it('takes the latest room, even when it fell', () => {
    const wide = recordReply(send(), 100n, {
      prepareAmount: '100',
      ...room('300', '0')
    });
    const narrow = recordReply(wide, 100n, room('300', '280'));
    assert.equal(nextPacket(narrow)?.amount, 20n);
  });

  it('takes the latest rate, better or worse', () => {
    const first = recordReply(send(), 10n, {
      prepareAmount: '20',
      ...room('100', '0')
    });
    assert.equal(nextPacket(first)?.amount, 50n);
    const worse = recordReply(first, 10n, { prepareAmount: '10' });
    assert.equal(nextPacket(worse)?.amount, 100n);
    const better = recordReply(worse, 10n, { prepareAmount: '40' });
    assert.equal(nextPacket(better)?.amount, 25n);
  });

  it('is full once the room takes less than one unit of the sender', () => {
    // 1 arrives as 2, and 1 of room is left.
    const nearly = recordReply(send(), 10n, {
      prepareAmount: '20',
      ...room('21', '20')
    });
    assert.equal(receiverIsFull(nearly), true);
    const none = recordReply(send(), 10n, {
      prepareAmount: '10',
      ...room('20', '25')
    });
    assert.equal(none.receiveRoom, '0');
    assert.equal(receiverIsFull(none), true);
  });

  it('reads a refusal as for room only when what arrived passed it', () => {
    assert.equal(
      refusedForRoom({ prepareAmount: '35', ...room('50', '30') }),
      true
    );
    assert.equal(
      refusedForRoom({ prepareAmount: '20', ...room('50', '30') }),
      false
    );
    assert.equal(refusedForRoom({ prepareAmount: '35' }), false);
  });

  it('takes the packets in flight from the room', () => {
    const replied = recordReply(send(), 100n, {
      prepareAmount: '100',
      ...room('150', '0')
    });
    const sending = recordPacketSent(
      replied,
      nextPacket(replied, 4)!,
      sentPacket(1, '100')
    );
    assert.equal(nextPacket(sending, 4)?.amount, 50n);
    const full = recordPacketSent(
      sending,
      nextPacket(sending, 4)!,
      sentPacket(2, '50')
    );
    assert.equal(nextPacket(full, 4), undefined);
    assert.equal(receiverIsFull(full), false);
  });

  it('counts a refusal for room only for a packet sized within the room known', () => {
    const refusal = { prepareAmount: '10', ...room('100', '95') };
    // No room known yet: the packet wasn't sized to one.
    const first = recordRefusedForRoom(
      fill(send({ maxPacketAmount: '10' }), 4),
      'packet-1',
      10n,
      refusal
    );
    assert.equal(first.resentForRoom, 0);
    assert.equal(first.receiveRoom, '5');
    assert.equal(first.inFlight?.length, 3);
    // Sized at 10 before the room of 5 was known.
    const second = recordRefusedForRoom(first, 'packet-2', 10n, refusal);
    assert.equal(second.resentForRoom, 0);
    // Sized within the room of 5, and still refused: it counts.
    const third = recordRefusedForRoom(second, 'packet-3', 5n, {
      prepareAmount: '5',
      ...room('100', '97')
    });
    assert.equal(third.resentForRoom, 1);
  });

  it('counts resends for room from the last fulfilled packet', () => {
    const fulfilled = recordPacketFulfilled(
      { ...send(), resentForRoom: 2 },
      'packet-1',
      10n,
      10n
    );
    assert.equal(fulfilled.resentForRoom, 0);
  });
});

describe("the receiver's room and the sender's own packets in flight", () => {
  // The room a receiver reports doesn't take off packets it has taken but not
  // yet counted. 90 left to receive, four packets of 25 in flight: the
  // fourth is refused for room with 15 really left.
  const sending = fill(send({ amount: '100', maxPacketAmount: '25' }), 4);
  const reply = {
    prepareAmount: '25',
    receiveMax: '90',
    totalReceived: '0'
  };

  it('reads a refusal the other packets caused as a refusal for room', () => {
    assert.equal(refusedForRoom(reply), false);
    assert.equal(refusedForRoomInFlight(sending, 'packet-4', 25n, reply), true);
  });

  it('reads a packet the room had space for, with the others, as final', () => {
    assert.equal(
      refusedForRoomInFlight(sending, 'packet-4', 25n, {
        ...reply,
        receiveMax: '100'
      }),
      false
    );
  });

  it("counts the others at the refused packet's rate", () => {
    // Each 25 arrives as 50: three others arrive as 150.
    const halfRate = { prepareAmount: '50', totalReceived: '0' };
    assert.equal(
      refusedForRoomInFlight(sending, 'packet-4', 25n, {
        ...halfRate,
        receiveMax: '199'
      }),
      true
    );
    assert.equal(
      refusedForRoomInFlight(sending, 'packet-4', 25n, {
        ...halfRate,
        receiveMax: '200'
      }),
      false
    );
  });
});

describe('when the send timer wakes a send', () => {
  it('at its deadline when nothing is in flight', () => {
    const idle = send();
    assert.equal(wakeAtOf(idle)?.getTime(), idle.expiresAt.getTime());
  });

  it('when a packet in flight is lost, before the deadline', () => {
    const sending = fill(send({ maxPacketAmount: '100' }), 1);
    const sent = inFlightOf(sending)![0];
    assert.equal(
      wakeAtOf(sending)?.getTime(),
      packetExpiry(sending, sent).getTime() + LOST_PACKET_GRACE_MS
    );
  });

  it('when its backoff ends, unless it is ending', () => {
    const now = new Date();
    const sending = fill(send({ maxPacketAmount: '100' }), 2);
    const retried = recordPacketRetried(sending, 'packet-1', now);
    assert.equal(
      wakeAtOf(retried)?.getTime(),
      new Date(retried.retryAt!).getTime()
    );
  });

  it('never once it has ended', () => {
    assert.equal(wakeAtOf(send({ state: 'COMPLETED' })), undefined);
  });
});
