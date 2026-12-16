import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  IPaymentSend,
  endSend,
  limitPacketSize,
  nextPacket,
  receiverIsFull,
  recordPacketFulfilled,
  recordPacketSent,
  recordReply,
  refusedForRoom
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
    sharedSecret: 'secret',
    expiresAt: new Date(Date.now() + 30_000),
    state: 'SENDING',
    ...overrides
  };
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
    const limited = limitPacketSize(send(), 100n);
    assert.equal(nextPacket(limited)?.amount, 100n);
    const nearlyDone = { ...limited, sentAmount: '300' };
    assert.equal(nextPacket(nearlyDone)?.amount, 50n);
  });

  it('is nothing once all of the payment is sent', () => {
    assert.equal(nextPacket(send({ sentAmount: '350' })), undefined);
  });

  it('asks for its share of the quote, rounded down', () => {
    const quoted = limitPacketSize(
      send({ amount: '3', minDestinationAmount: '10' }),
      1n
    );
    assert.equal(nextPacket(quoted)?.minDestinationAmount, 3n);
  });

  it('takes the next STREAM sequence', () => {
    let current = send();
    for (const expected of [1, 2, 3]) {
      const packet = nextPacket(current)!;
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
    assert.equal(sending.currentPacket?.packetId, 'packet-1');
    assert.equal(endSend(sending, 'FAILED').currentPacket, undefined);
  });
});

function sentPacket(n: number) {
  return {
    packetId: `packet-${n}`,
    amount: '1',
    executionCondition: 'condition',
    data: 'data'
  };
}

describe('a payment send', () => {
  it('adds up what fulfilled packets sent and delivered', () => {
    const once = recordPacketFulfilled(send(), 100n, 95n);
    const twice = recordPacketFulfilled(once, 100n, undefined);
    assert.equal(twice.sentAmount, '200');
    assert.equal(twice.deliveredAmount, '95');
  });

  it('never raises its packet limit', () => {
    const limited = limitPacketSize(limitPacketSize(send(), 50n), 80n);
    assert.equal(limited.maxPacketAmount, '50');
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

  it('counts resends for room from the last fulfilled packet', () => {
    const fulfilled = recordPacketFulfilled(
      { ...send(), resentForRoom: 2 },
      10n,
      10n
    );
    assert.equal(fulfilled.resentForRoom, 0);
  });
});
