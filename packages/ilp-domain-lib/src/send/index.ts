// An outgoing payment's send, as the packetizing sender keeps it (RZB-2). A
// payment goes as one packet unless a packet is refused, with F08 or for lack
// of room at the receiver. Then it goes as smaller packets, one at a time:
// no larger than the F08 named, and no more than the receiver has room for,
// as its last reply reported it. It ends when all of it is sent, the receiver
// is full or a packet fails.
export const PaymentSendState = {
  SENDING: 'SENDING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED'
} as const;
export type PaymentSendState = keyof typeof PaymentSendState;

export interface IPaymentSend {
  paymentId: string;
  paymentIntentId: string;
  peerId: string;
  requestId: string;
  destinationIlpAddress: string;
  assetCode: string;
  assetScale: number;
  // The whole payment, and what fulfilled packets have sent of it, in the
  // sender's units.
  amount: string;
  sentAmount: string;
  // What the receiver reported getting, summed over fulfilled packets, in
  // its own units.
  deliveredAmount: string;
  // The least the receiver must get for the whole payment: the quote's
  // receive amount. Each packet asks for its share. Absent without a quote.
  minDestinationAmount?: string;
  // The largest packet a peer on the path takes, from its F08.
  maxPacketAmount?: string;
  // Packets sent again, smaller, after an F08, since the last fulfilled
  // one. A peer that keeps naming a slightly smaller amount ends the
  // payment after a few, instead of getting packets back to back until the
  // deadline.
  resentAfterF08?: number;
  // The receiver's room for the sender's stream, Receive Max less Total
  // Received, in the receiver's units, from its latest reply that reported
  // them. Taken even when it fell. Absent until a reply reports it.
  receiveRoom?: string;
  // The rate the latest reply showed, as the packet's amount and what
  // arrived of it. The room is converted to the sender's units at this rate.
  // Not the best rate seen: once the rate fell, packets sized at the old one
  // would keep arriving as less than the room, down to nothing.
  expectedRate?: { sourceAmount: string; destinationAmount: string };
  // Packets sent again, smaller, after the receiver refused one for lack of
  // room, since the last fulfilled one. Bounds a receiver whose room keeps
  // moving, as resentAfterF08 bounds a path.
  resentForRoom?: number;
  // The STREAM sequence of the last packet sent. One set of credentials
  // serves the whole payment, so each packet takes the next sequence.
  sequence: number;
  // The packet in flight, saved before it is dispatched. While it is the
  // current packet, its answer hasn't been counted. A command that comes
  // again after a failed dispatch sends it again, as it was: same id, same
  // STREAM data. Sends saved before this field existed have none.
  currentPacket?: SentPacket;
  // Kept while the payment sends, to encrypt each packet. Dropped when it
  // ends.
  sharedSecret?: string;
  // No packet of the payment outlives this.
  expiresAt: Date;
  state: PaymentSendState;
  // Why a FAILED send ended, kept so that a command that comes again reports
  // it again. Sends that failed before this field existed have none.
  failure?: SendFailure;
  // The packet nothing had answered when a start ended the payment at its
  // deadline. If it turns out fulfilled, sentAmount leaves it out.
  unansweredPacketId?: string;
}

export interface SendFailure {
  failedAt: string;
  reason: 'REJECTED' | 'EXPIRED';
  rejectCode?: string;
  rejectMessage?: string;
}

export interface SentPacket {
  packetId: string;
  amount: string;
  executionCondition: string;
  data: string;
}

export interface NextPacket {
  amount: bigint;
  minDestinationAmount: bigint;
  sequence: number;
}

// The packet to send next, or undefined when all of the payment is sent.
// While the receiver has no room, the packet is 0: see receiverIsFull.
export function nextPacket(send: IPaymentSend): NextPacket | undefined {
  const amount = BigInt(send.amount);
  const remaining = amount - BigInt(send.sentAmount);
  if (remaining <= 0n) return undefined;

  let packet = remaining;
  const max =
    send.maxPacketAmount !== undefined ? BigInt(send.maxPacketAmount) : null;
  if (max !== null && max < packet) packet = max;
  const room = roomInSourceUnits(send);
  if (room !== undefined && room < packet) packet = room;
  return {
    amount: packet,
    minDestinationAmount: packetMinimum(send, packet),
    sequence: send.sequence + 1
  };
}

// The receiver has no room for one unit of the sender's asset, so the
// payment ends with what it sent (RZB-2).
export function receiverIsFull(send: IPaymentSend): boolean {
  return roomInSourceUnits(send) === 0n;
}

// The least the sender may offer that fills the receiver's room at the
// expected rate, or comes as near as its units allow without passing it.
// Hops round down, so several amounts can arrive as the same one; anything
// above the least is paid by the sender and never reaches the receiver. With
// no room it is 0 whatever the rate: a small packet could still arrive as 0,
// which a full receiver takes. Undefined while no reply has reported a room,
// or a rate to convert it at.
function roomInSourceUnits(send: IPaymentSend): bigint | undefined {
  if (send.receiveRoom === undefined) return undefined;
  const room = BigInt(send.receiveRoom);
  if (room === 0n) return 0n;
  if (send.expectedRate === undefined) return undefined;
  const source = BigInt(send.expectedRate.sourceAmount);
  const destination = BigInt(send.expectedRate.destinationAmount);
  if (destination === 0n) return undefined;
  const fills = (room * source + destination - 1n) / destination;
  const arrives = (fills * destination) / source;
  return arrives > room ? fills - 1n : fills;
}

// What a reply to one of the payment's packets tells the sender, refused or
// fulfilled: the receiver's room, when it reports it, and the rate.
export function recordReply(
  send: IPaymentSend,
  packetAmount: bigint,
  reply: {
    prepareAmount?: string;
    receiveMax?: string;
    totalReceived?: string;
  }
): IPaymentSend {
  let next = send;
  if (reply.receiveMax !== undefined && reply.totalReceived !== undefined) {
    const room = BigInt(reply.receiveMax) - BigInt(reply.totalReceived);
    next = { ...next, receiveRoom: (room > 0n ? room : 0n).toString() };
  }
  if (reply.prepareAmount !== undefined && packetAmount > 0n) {
    next = {
      ...next,
      expectedRate: {
        sourceAmount: packetAmount.toString(),
        destinationAmount: reply.prepareAmount
      }
    };
  }
  return next;
}

// The receiver refused a packet that arrived as more than the room it
// reports (RZB-2, RZB-3): the next packet is sized to that room.
export function refusedForRoom(reply: {
  prepareAmount?: string;
  receiveMax?: string;
  totalReceived?: string;
}): boolean {
  if (
    reply.prepareAmount === undefined ||
    reply.receiveMax === undefined ||
    reply.totalReceived === undefined
  ) {
    return false;
  }
  return (
    BigInt(reply.prepareAmount) >
    BigInt(reply.receiveMax) - BigInt(reply.totalReceived)
  );
}

export function recordResentForRoom(send: IPaymentSend): IPaymentSend {
  return { ...send, resentForRoom: (send.resentForRoom ?? 0) + 1 };
}

// A packet's share of the payment's minimum, rounded down so the shares
// never ask for more than the whole. Without a quote there is no rate, and
// the floor is the amount sent, as before RZB-2. Sends saved before Mongo
// left undefined fields out hold a null.
function packetMinimum(send: IPaymentSend, packet: bigint): bigint {
  if (send.minDestinationAmount == null) return packet;
  return (packet * BigInt(send.minDestinationAmount)) / BigInt(send.amount);
}

export function recordPacketSent(
  send: IPaymentSend,
  packet: NextPacket,
  sent: SentPacket
): IPaymentSend {
  return { ...send, sequence: packet.sequence, currentPacket: sent };
}

export function recordPacketFulfilled(
  send: IPaymentSend,
  amount: bigint,
  deliveredAmount: bigint | undefined
): IPaymentSend {
  return {
    ...send,
    resentAfterF08: 0,
    resentForRoom: 0,
    sentAmount: (BigInt(send.sentAmount) + amount).toString(),
    deliveredAmount: (
      BigInt(send.deliveredAmount) + (deliveredAmount ?? 0n)
    ).toString()
  };
}

// After an F08, every later packet stays at or below the amount it named.
export function limitPacketSize(
  send: IPaymentSend,
  maxPacketAmount: bigint
): IPaymentSend {
  const current =
    send.maxPacketAmount !== undefined ? BigInt(send.maxPacketAmount) : null;
  const max =
    current !== null && current < maxPacketAmount ? current : maxPacketAmount;
  return {
    ...send,
    maxPacketAmount: max.toString(),
    resentAfterF08: (send.resentAfterF08 ?? 0) + 1
  };
}

export function endSend(
  send: IPaymentSend,
  state: Exclude<PaymentSendState, 'SENDING'>
): IPaymentSend {
  const ended = { ...send, state };
  delete ended.sharedSecret;
  delete ended.currentPacket;
  return ended;
}
