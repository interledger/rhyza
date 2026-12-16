// An outgoing payment's send, as the packetizing sender keeps it (RZB-2). A
// payment goes as one packet unless a packet is refused with F08; then it
// goes as packets no larger than the F08 named, a few in flight at once,
// until all of it is sent, a final error ends it, or its deadline passes.
// A temporary error or a timeout backs off and sends that amount again.
export const PaymentSendState = {
  SENDING: 'SENDING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED'
} as const;
export type PaymentSendState = keyof typeof PaymentSendState;

// Why a payment ended without sending all of it.
export interface SendFailure {
  failedAt: string;
  reason: 'REJECTED' | 'EXPIRED';
  rejectCode?: string;
  rejectMessage?: string;
}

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
  // deadline. An F08 for a packet sized before a smaller limit was known
  // isn't counted: it tells nothing new.
  resentAfterF08?: number;
  // The STREAM sequence of the last packet sent. One set of credentials
  // serves the whole payment, so each packet takes the next sequence.
  sequence: number;
  // The packets in flight, each saved before it is dispatched. While a
  // packet is here, its answer hasn't been counted. A command that comes
  // again after a failed dispatch sends the ones still unanswered again, as
  // they were: same id, same STREAM data.
  inFlight?: SentPacket[];
  // The one packet in flight, as sends saved before several could be in
  // flight kept it. Read as `inFlight`; never written.
  currentPacket?: SentPacket;
  // Temporary errors and timeouts in a row, since the last fulfilled packet.
  // Each backs off longer.
  failuresInARow?: number;
  // No new packet leaves before this: the send is backing off.
  retryAt?: Date;
  // A final error ended the payment. No new packet leaves, and it fails
  // with this once the packets in flight are answered, so that what it
  // reports sent counts them.
  ending?: SendFailure;
  // Kept while the payment sends, to encrypt each packet. Dropped when it
  // ends.
  sharedSecret?: string;
  // The payment's deadline. No packet of the payment outlives it, and none
  // leaves after it.
  expiresAt: Date;
  state: PaymentSendState;
  // Counts saves, so that two commands for the same payment, handled at
  // once, can't overwrite each other's changes. Absent before the first.
  revision?: number;
}

// Another command saved the send since it was read. The command fails, and
// is delivered again on the send as it is now.
export class PaymentSendConflict extends Error {}

export interface SentPacket {
  packetId: string;
  amount: string;
  executionCondition: string;
  data: string;
  // The packet's own expiry, at or before the payment's deadline. Absent
  // from packets saved before packets had their own, which expire with the
  // payment.
  expiresAt?: string;
}

export interface NextPacket {
  amount: bigint;
  minDestinationAmount: bigint;
  sequence: number;
}

// Backing off after a temporary error or a timeout: 1 s, doubling with each
// one in a row, up to 30 s.
export const RETRY_BACKOFF_BASE_MS = 1_000;
export const RETRY_BACKOFF_MAX_MS = 30_000;

export function retryBackoffMs(failuresInARow: number): number {
  const doublings = Math.max(0, Math.min(failuresInARow - 1, 30));
  return Math.min(RETRY_BACKOFF_BASE_MS * 2 ** doublings, RETRY_BACKOFF_MAX_MS);
}

// The packets in flight. Undefined for a send saved before packets in
// flight were kept, which counts answers as it always did.
export function inFlightOf(send: IPaymentSend): SentPacket[] | undefined {
  if (send.inFlight) return send.inFlight;
  if (send.currentPacket) return [send.currentPacket];
  return undefined;
}

export function isInFlight(send: IPaymentSend, packetId: string): boolean {
  return inFlightOf(send)?.some((p) => p.packetId === packetId) === true;
}

function inFlightAmount(send: IPaymentSend): bigint {
  return (inFlightOf(send) ?? []).reduce(
    (sum, p) => sum + BigInt(p.amount),
    0n
  );
}

// All of the payment has been fulfilled.
export function isFullySent(send: IPaymentSend): boolean {
  return BigInt(send.sentAmount) >= BigInt(send.amount);
}

// The packet to send next, or undefined when the rest of the payment is in
// flight or sent, or `maxInFlight` packets are already in flight.
export function nextPacket(
  send: IPaymentSend,
  maxInFlight = 1
): NextPacket | undefined {
  if ((inFlightOf(send) ?? []).length >= maxInFlight) return undefined;
  const amount = BigInt(send.amount);
  const remaining = amount - BigInt(send.sentAmount) - inFlightAmount(send);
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
  const recorded: IPaymentSend = {
    ...send,
    sequence: packet.sequence,
    inFlight: [...(inFlightOf(send) ?? []), sent]
  };
  delete recorded.currentPacket;
  return recorded;
}

// The packet is no longer in flight; its answer has been counted.
function withoutPacket(send: IPaymentSend, packetId: string): IPaymentSend {
  const answered: IPaymentSend = {
    ...send,
    inFlight: (inFlightOf(send) ?? []).filter((p) => p.packetId !== packetId)
  };
  delete answered.currentPacket;
  return answered;
}

export function recordPacketFulfilled(
  send: IPaymentSend,
  packetId: string,
  amount: bigint,
  deliveredAmount: bigint | undefined
): IPaymentSend {
  // The path works again: no more backing off.
  const fulfilled: IPaymentSend = {
    ...withoutPacket(send, packetId),
    resentAfterF08: 0,
    failuresInARow: 0,
    sentAmount: (BigInt(send.sentAmount) + amount).toString(),
    deliveredAmount: (
      BigInt(send.deliveredAmount) + (deliveredAmount ?? 0n)
    ).toString()
  };
  delete fulfilled.retryAt;
  return fulfilled;
}

// A temporary error or a timeout: the packet's amount goes again, once the
// send has backed off. A Fulfill that came too late counts as a timeout
// (RZB-4).
export function recordPacketRetried(
  send: IPaymentSend,
  packetId: string,
  now: Date = new Date()
): IPaymentSend {
  const failuresInARow = (send.failuresInARow ?? 0) + 1;
  const backoffUntil = now.getTime() + retryBackoffMs(failuresInARow);
  // A backoff already running that ends later is kept.
  const retryAt =
    send.retryAt && new Date(send.retryAt).getTime() > backoffUntil
      ? new Date(send.retryAt)
      : new Date(backoffUntil);
  return { ...withoutPacket(send, packetId), failuresInARow, retryAt };
}

// After an F08, every later packet stays at or below the amount it named.
// The refused packet's amount goes again, at once, in packets that fit.
export function limitPacketSize(
  send: IPaymentSend,
  packetId: string,
  refusedAmount: bigint,
  maxPacketAmount: bigint
): IPaymentSend {
  const current =
    send.maxPacketAmount !== undefined ? BigInt(send.maxPacketAmount) : null;
  const max =
    current !== null && current < maxPacketAmount ? current : maxPacketAmount;
  // A packet sized before a smaller limit was known was bound to be refused.
  const counts = current === null || refusedAmount <= current;
  return {
    ...withoutPacket(send, packetId),
    maxPacketAmount: max.toString(),
    resentAfterF08: (send.resentAfterF08 ?? 0) + (counts ? 1 : 0)
  };
}

// A final error: no new packet leaves, and the payment fails once the
// packets in flight are answered. The first final error is the one kept.
export function recordPacketEnded(
  send: IPaymentSend,
  packetId: string,
  failure: SendFailure
): IPaymentSend {
  return { ...withoutPacket(send, packetId), ending: send.ending ?? failure };
}

export function endSend(
  send: IPaymentSend,
  state: Exclude<PaymentSendState, 'SENDING'>
): IPaymentSend {
  const ended = { ...send, state };
  delete ended.sharedSecret;
  delete ended.currentPacket;
  delete ended.retryAt;
  ended.inFlight = [];
  return ended;
}
