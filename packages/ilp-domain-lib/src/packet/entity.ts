import { PacketInvalidState } from './errors';
import {
  IPacketCorrelation,
  InboundPrepareSnapshot,
  PacketState,
  QuoteProbe,
  QuoteResult
} from './interfaces';

export class PacketCorrelation {
  private constructor(private readonly _data: IPacketCorrelation) {}

  static createQuote(args: {
    packetId: string;
    peerId: string;
    paymentIntentId: string;
    expiresAt: Date;
    quoteId: string;
    requestId: string;
    sharedSecret?: string;
    inboundPrepare?: InboundPrepareSnapshot;
    probe?: QuoteProbe;
  }): PacketCorrelation {
    return new PacketCorrelation({ ...args, kind: 'QUOTE', state: 'PENDING' });
  }

  static createPayment(args: {
    packetId: string;
    peerId: string;
    paymentIntentId: string;
    expiresAt: Date;
    paymentId: string;
    requestId: string;
    executionCondition?: string;
    sharedSecret?: string;
    inboundPrepare?: InboundPrepareSnapshot;
    amount?: string;
  }): PacketCorrelation {
    return new PacketCorrelation({
      ...args,
      kind: 'PAYMENT',
      state: 'PENDING'
    });
  }

  static fromObject(obj: IPacketCorrelation): PacketCorrelation {
    return new PacketCorrelation(obj);
  }

  toObject(): IPacketCorrelation {
    return this._data;
  }

  fulfill(): PacketCorrelation {
    this.assertPending();
    return this.withState('FULFILLED');
  }

  reject(): PacketCorrelation {
    this.assertPending();
    return this.withState('REJECTED');
  }

  expire(): PacketCorrelation {
    this.assertPending();
    return this.withState('EXPIRED');
  }

  // Keeps how an outbound probe ended its quote.
  withQuoteResult(result: QuoteResult): PacketCorrelation {
    const data = this._data;
    if (data.kind !== 'QUOTE' || data.inboundPrepare) {
      throw new PacketInvalidState(
        `Packet ${data.packetId} is not an outbound probe`
      );
    }
    return new PacketCorrelation({ ...data, result });
  }

  // Keeps the smaller probe that is about to be sent after this one's F08.
  withNextProbe(nextProbe: {
    packetId: string;
    data: string;
  }): PacketCorrelation {
    this.assertPending();
    const data = this._data;
    if (data.kind !== 'QUOTE' || data.inboundPrepare) {
      throw new PacketInvalidState(
        `Packet ${data.packetId} is not an outbound probe`
      );
    }
    return new PacketCorrelation({ ...data, nextProbe });
  }

  // Records that an inbound payment's Fulfill is about to be sent.
  attemptFulfill(): PacketCorrelation {
    this.assertPending();
    const data = this._data;
    if (data.kind !== 'PAYMENT' || !data.inboundPrepare) {
      throw new PacketInvalidState(
        `Packet ${data.packetId} is not an inbound payment`
      );
    }
    return new PacketCorrelation({ ...data, fulfillAttempted: true });
  }

  // Records a Fulfill processed after the Prepare expired, on an outbound
  // payment packet. It never changes the state: the packet stays not
  // delivered, and a pending one still expires or takes its R00 as before,
  // whichever comes first. A repeat keeps the first time.
  recordLateFulfill(at: Date): PacketCorrelation {
    const data = this._data;
    if (data.kind !== 'PAYMENT' || data.inboundPrepare) {
      throw new PacketInvalidState(
        `Packet ${data.packetId} is not an outbound payment`
      );
    }
    if (data.state === 'FULFILLED') {
      throw new PacketInvalidState(
        `Packet ${data.packetId} was fulfilled in time`
      );
    }
    if (data.lateFulfilledAt) {
      return this;
    }
    return new PacketCorrelation({ ...data, lateFulfilledAt: at });
  }

  private assertPending(): void {
    if (this._data.state !== 'PENDING') {
      throw new PacketInvalidState(
        `Packet ${this._data.packetId} is already terminal (${this._data.state})`
      );
    }
  }

  // Every transition here is to a terminal state, so the STREAM shared secret
  // has done its job: it exists only to decrypt the probe or fulfill reply,
  // which has either arrived or never will. Dropping it keeps a live key out
  // of a record that outlives the 30-second packet by design.
  private withState(state: PacketState): PacketCorrelation {
    const next = { ...this._data, state };
    delete next.sharedSecret;
    if (next.kind === 'QUOTE') delete next.nextProbe;
    return new PacketCorrelation(next);
  }
}
