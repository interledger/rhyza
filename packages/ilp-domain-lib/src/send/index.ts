// An outgoing payment's send, as the packetizing sender keeps it (RZB-2). A
// payment goes as one packet unless a packet is refused with F08; then it
// goes as packets no larger than the F08 named, one at a time, until all of
// it is sent or a packet fails. No packet offers more than the receiver has
// room for, as its last reply reported it.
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
  // The best rate a reply showed, as the packet's amount and what arrived
  // of it. The room is converted to the sender's units at this rate.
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

// The most the sender may offer so that what arrives, at the expected rate,
// is no more than the receiver's room. Hops round down, so it is the
// largest amount x with floor(x * destination / source) <= room: rounding
// further down could leave the last units of room unreachable. Undefined
// while no reply has reported a room and a rate.
function roomInSourceUnits(send: IPaymentSend): bigint | undefined {
  if (send.receiveRoom === undefined || send.expectedRate === undefined) {
    return undefined;
  }
  const room = BigInt(send.receiveRoom);
  const source = BigInt(send.expectedRate.sourceAmount);
  const destination = BigInt(send.expectedRate.destinationAmount);
  if (destination === 0n) return undefined;
  return ((room + 1n) * source - 1n) / destination;
}

// What a reply to one of the payment's packets tells the sender, refused or
// fulfilled: the receiver's room, when it reports it, and the rate, which
// the sender keeps when it is the best it saw.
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
    const arrived = BigInt(reply.prepareAmount);
    const best = next.expectedRate;
    if (
      best === undefined ||
      arrived * BigInt(best.sourceAmount) >
        BigInt(best.destinationAmount) * packetAmount
    ) {
      next = {
        ...next,
        expectedRate: {
          sourceAmount: packetAmount.toString(),
          destinationAmount: arrived.toString()
        }
      };
    }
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
// the floor is the amount sent, as before RZB-2.
function packetMinimum(send: IPaymentSend, packet: bigint): bigint {
  if (send.minDestinationAmount === undefined) return packet;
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
