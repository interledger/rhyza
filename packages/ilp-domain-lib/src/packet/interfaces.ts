export const PacketState = {
  PENDING: 'PENDING',
  FULFILLED: 'FULFILLED',
  REJECTED: 'REJECTED',
  EXPIRED: 'EXPIRED'
} as const;
export type PacketState = keyof typeof PacketState;

interface BasePacketCorrelation {
  packetId: string;
  peerId: string;
  paymentIntentId: string;
  expiresAt: Date;
  state: PacketState;
  // Present on inbound packets so a later fulfill/reject can rebuild the
  // STREAM reply. Outbound packets never have one.
  inboundPrepare?: InboundPrepareSnapshot;
  // Outbound packets store the STREAM shared secret to decrypt the reply
  // (quote reject or payment fulfill). Dropped when the packet goes terminal.
  sharedSecret?: string;
}

interface QuotePacketCorrelation extends BasePacketCorrelation {
  kind: 'QUOTE';
  quoteId: string;
  requestId: string;
  // Outbound probes keep what they sent, so a probe refused with F08 can be
  // sent again at the amount the F08 names (RZB-2).
  probe?: QuoteProbe;
  // How an outbound probe ended its quote, kept so that a command that comes
  // again reports it again: the secret that decrypts the answer is gone by
  // then. Absent on a probe sent again after an F08, which ended nothing.
  result?: QuoteResult;
  // The smaller probe sent after this one's F08, kept before it is sent, so
  // that a command that comes again sends the same one. Dropped when this
  // packet goes terminal.
  nextProbe?: { packetId: string; data: string };
}

export type QuoteResult =
  | { destinationAmount: string }
  | { rejectCode?: string; rejectMessage?: string; expired: boolean };

export interface QuoteProbe {
  destinationIlpAddress: string;
  sourceAmount: string;
  sourceAssetCode: string;
  sourceAssetScale: number;
  // How many probes of this quote went before this one, after an F08 each.
  retries: number;
}

interface PaymentPacketCorrelation extends BasePacketCorrelation {
  kind: 'PAYMENT';
  paymentId: string;
  requestId: string;
  // Outbound prepares store the base64 execution condition so a later
  // fulfill can be hashed against it.
  executionCondition?: string;
  // Outbound prepares store the amount sent, so a late Fulfill is listed
  // with it (RZB-4).
  amount?: string;
  // A Fulfill that matched the condition but was processed after the
  // Prepare expired. The packet stays not delivered: the payment was failed
  // and its reservation released, while the peer may have paid it (RZB-4).
  lateFulfilledAt?: Date;
  // Set on an inbound packet before its Fulfill is first sent. From then on
  // the peer may have the Fulfill, so the packet is never failed for its
  // expiry.
  fulfillAttempted?: boolean;
}

export type IPacketCorrelation =
  | QuotePacketCorrelation
  | PaymentPacketCorrelation;

export interface InboundPrepareSnapshot {
  destinationIlpAddress: string;
  amount: string;
  expiresAt: string;
  executionCondition: string;
  data: string;
}

// To be implemented by the adapter for sending packets.
export interface IPeeringClient {
  dispatch(input: PacketDispatch): Promise<void>;
  dispatchReject(input: RejectDispatch): Promise<void>;
  dispatchFulfill(input: FulfillDispatch): Promise<void>;
}

export interface InboundReplyDispatch {
  peerId: string;
  packetId: string;
  // Prepare `expiresAt`, used as the RFC 0035 callback retry budget.
  // Fulfill/reject packets have no expiry of their own.
  callbackDeadline: string;
}

export interface FulfillDispatch extends InboundReplyDispatch {
  fulfillment: string;
  data?: string;
}

export interface RejectDispatch extends InboundReplyDispatch {
  rejectCode: string;
  rejectMessage?: string;
  triggeredBy?: string;
  data?: string;
}

export type PacketDispatch = QuoteDispatch | PaymentDispatch;

export interface QuoteDispatch {
  type: 'QUOTE';
  peerId: string;
  packetId: string;
  paymentIntentId: string;
  quoteId: string;
  destinationIlpAddress: string;
  sourceAmount: string;
  sourceAssetCode: string;
  sourceAssetScale: number;
  expiresAt: string;
  data: string;
}

export interface PaymentDispatch {
  type: 'PAYMENT';
  peerId: string;
  packetId: string;
  paymentIntentId: string;
  paymentId: string;
  destinationIlpAddress: string;
  amount: string;
  assetCode: string;
  assetScale: number;
  expiresAt: string;
  sharedSecret: string;
  executionCondition: string;
  data: string;
}
