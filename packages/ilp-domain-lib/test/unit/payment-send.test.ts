import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  IPaymentSend,
  endSend,
  limitPacketSize,
  nextPacket,
  recordPacketFulfilled,
  recordPacketSent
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
