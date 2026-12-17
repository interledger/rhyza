// An outgoing payment's send, as the packetizing sender keeps it (RZB-2). A
// payment goes as one packet unless a packet is refused, with F08 or for lack
// of room at the receiver. Then it goes as smaller packets, a few in flight
// at once: no larger than the F08 named, and no more than the receiver has
// room for, as its last reply reported it, less what is in flight. It ends
// when all of it is sent, the receiver is full, a final error ends it, or
// its deadline passes. A temporary error or a timeout backs off and sends
// that amount again.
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
  // When the send timer is next due to wake it (wakeAtOf). Kept by the
  // repository on each save, so that the timer finds and orders sends by
  // it. Absent once the send has ended, and on sends saved before it.
  wakeAt?: Date;
  // Why a FAILED send ended, kept so that a command that comes again reports
  // it again. Sends that failed before this field existed have none.
  failure?: SendFailure;
  // Packets nothing had answered when a command that came again counted them
  // as timeouts by the clock (resumeSend). If one turns out fulfilled, in
  // time, its amount was not counted, and may have gone again.
  unansweredPacketIds?: string[];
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

// How long past its expiry a packet in flight may stay unanswered before
// the send counts it as a timeout itself. The connector expires every packet
// it holds at its expiry, so only a packet it never held, its dispatch lost,
// gets here. Kept well under Payments' grace after the payment's deadline
// (PAYMENT_EXPIRY_GRACE_MS, 5 s), with the send timer's interval (1 s) and
// Kafka on top, so that ILP reports a payment whose last packet was lost
// before Payments expires it (RHY-296).
export const LOST_PACKET_GRACE_MS = 1_000;

// A packet's own expiry. A packet saved before packets had their own
// expires with its payment.
export function packetExpiry(send: IPaymentSend, sent: SentPacket): Date {
  return sent.expiresAt ? new Date(sent.expiresAt) : new Date(send.expiresAt);
}

// The packet was never answered and never will be: see LOST_PACKET_GRACE_MS.
export function isLost(
  send: IPaymentSend,
  sent: SentPacket,
  now: Date = new Date()
): boolean {
  return (
    now.getTime() >= packetExpiry(send, sent).getTime() + LOST_PACKET_GRACE_MS
  );
}

// When the send timer should next wake a send still sending (RZB-2): its
// backoff ends, a packet in flight is lost, or, with nothing in flight, its
// deadline. With packets in flight the deadline needs no wake-up: none
// outlives it, so each is answered or lost by then. Undefined once it ended.
export function wakeAtOf(send: IPaymentSend): Date | undefined {
  if (send.state !== PaymentSendState.SENDING) return undefined;
  const inFlight = inFlightOf(send) ?? [];
  const due = inFlight.map(
    (sent) => packetExpiry(send, sent).getTime() + LOST_PACKET_GRACE_MS
  );
  if (send.retryAt && !send.ending) due.push(new Date(send.retryAt).getTime());
  if (inFlight.length === 0) due.push(new Date(send.expiresAt).getTime());
  return due.length > 0 ? new Date(Math.min(...due)) : undefined;
}

// Backing off after a temporary error or a timeout: 1 s, doubling with each
// round of them in a row, up to 30 s. The packets in flight when one fails
// often fail together, so failures while a backoff is running are one round.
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
// flight or sent, `maxInFlight` packets are already in flight, or the
// packets in flight fill the receiver's room. While the receiver has no room
// and nothing is in flight, the packet is 0: see receiverIsFull.
export function nextPacket(
  send: IPaymentSend,
  maxInFlight = 1
): NextPacket | undefined {
  if ((inFlightOf(send) ?? []).length >= maxInFlight) return undefined;
  const amount = BigInt(send.amount);
  const remaining = amount - BigInt(send.sentAmount) - inFlightAmount(send);
  if (remaining <= 0n) return undefined;

  let packet = remaining;
  const max =
    send.maxPacketAmount !== undefined ? BigInt(send.maxPacketAmount) : null;
  if (max !== null && max < packet) packet = max;
  // The receiver hasn't counted the packets in flight in the room it last
  // reported, so they take from it: four packets in flight can't each be
  // sized to the whole room.
  const room = roomInSourceUnits(send);
  if (room !== undefined) {
    const inFlight = inFlightAmount(send);
    const left = room - inFlight;
    if (left <= 0n && inFlight > 0n) return undefined;
    if (left < packet) packet = left > 0n ? left : 0n;
  }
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

// refusedForRoom for one of the payment's packets. The room the receiver
// reports doesn't take off this stream's other packets in flight, which it
// may have taken without counting them yet: their share, at the refused
// packet's rate, is taken off it first. Otherwise a packet refused because
// the sender's own packets filled the room reads as a final F99.
export function refusedForRoomInFlight(
  send: IPaymentSend,
  packetId: string,
  packetAmount: bigint,
  reply: {
    prepareAmount?: string;
    receiveMax?: string;
    totalReceived?: string;
  }
): boolean {
  if (
    reply.prepareAmount === undefined ||
    reply.receiveMax === undefined ||
    reply.totalReceived === undefined
  ) {
    return false;
  }
  const arrived = BigInt(reply.prepareAmount);
  const others = (inFlightOf(send) ?? [])
    .filter((p) => p.packetId !== packetId)
    .reduce((sum, p) => sum + BigInt(p.amount), 0n);
  // Rounded up, so that a packet refused for room is never read as final.
  const othersArrive =
    packetAmount > 0n
      ? (others * arrived + packetAmount - 1n) / packetAmount
      : 0n;
  const room = BigInt(reply.receiveMax) - BigInt(reply.totalReceived);
  return arrived > room - othersArrive;
}

// The receiver refused the packet for lack of room (RZB-2, RZB-3): it is
// answered, and the next packet is sized to the room the refusal reported.
// As with an F08, a packet sized before a smaller room was known was bound
// to be refused, so it doesn't count toward the resends: with several in
// flight, one round of refusals would otherwise end the payment. Nor does
// one sized before any reply reported a room.
export function recordRefusedForRoom(
  send: IPaymentSend,
  packetId: string,
  refusedAmount: bigint,
  reply: {
    prepareAmount?: string;
    receiveMax?: string;
    totalReceived?: string;
  }
): IPaymentSend {
  const known = roomInSourceUnits(send);
  const counts = known !== undefined && refusedAmount <= known;
  return {
    ...withoutPacket(recordReply(send, refusedAmount, reply), packetId),
    resentForRoom: (send.resentForRoom ?? 0) + (counts ? 1 : 0)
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
    resentForRoom: 0,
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
  const answered = withoutPacket(send, packetId);
  // Ending: nothing more leaves, so there is nothing to back off for.
  if (send.ending) return answered;
  // Already backing off: the same round.
  if (send.retryAt && new Date(send.retryAt).getTime() > now.getTime()) {
    return answered;
  }
  const failuresInARow = (send.failuresInARow ?? 0) + 1;
  return {
    ...answered,
    failuresInARow,
    retryAt: new Date(now.getTime() + retryBackoffMs(failuresInARow))
  };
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
  return endingSend(withoutPacket(send, packetId), failure);
}

// A packet counted as a timeout by the clock, while nothing had answered it.
// A Fulfill in time may still be on its way for it (unansweredPacketIds).
export function recordUnanswered(
  send: IPaymentSend,
  packetId: string
): IPaymentSend {
  return {
    ...send,
    unansweredPacketIds: [...(send.unansweredPacketIds ?? []), packetId]
  };
}

// The payment is ending: nothing more leaves, and it fails with the first
// failure kept once its packets in flight are answered. There is no backoff
// to wake it for: the packets' answers, or the lost-packet check, end it.
export function endingSend(
  send: IPaymentSend,
  failure: SendFailure
): IPaymentSend {
  const ending = { ...send, ending: send.ending ?? failure };
  delete ending.retryAt;
  return ending;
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
