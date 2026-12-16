// An outgoing payment's send, as the packetizing sender keeps it (RZB-2). A
// payment goes as one packet unless a packet is refused with F08; then it
// goes as packets no larger than the F08 named, one at a time, until all of
// it is sent or a packet fails.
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
export function nextPacket(send: IPaymentSend): NextPacket | undefined {
  const amount = BigInt(send.amount);
  const remaining = amount - BigInt(send.sentAmount);
  if (remaining <= 0n) return undefined;

  const max =
    send.maxPacketAmount !== undefined ? BigInt(send.maxPacketAmount) : null;
  const packet = max !== null && max < remaining ? max : remaining;
  return {
    amount: packet,
    minDestinationAmount: packetMinimum(send, packet),
    sequence: send.sequence + 1
  };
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
