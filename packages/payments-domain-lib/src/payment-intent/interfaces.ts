import { IPage, IPageOpts } from 'common-types-lib';

import {
  InboundPaymentValidationFailedPayload,
  PaymentIntentState,
  SentPaymentState,
  InboundPaymentState
} from 'payments-public-types-lib';

export { PaymentIntentState, SentPaymentState, InboundPaymentState };

export const PaymentIntentDestination = {
  LOCAL: 'LOCAL',
  REMOTE: 'REMOTE'
} as const;
export type PaymentIntentDestination = keyof typeof PaymentIntentDestination;

export const QuoteState = {
  PENDING: 'PENDING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED'
} as const;
export type QuoteState = keyof typeof QuoteState;

export interface IQuoteRoute {
  peerId: string;
  peerAssetCode: string;
  peerAssetScale: number;
  sourceAmount: bigint;
  senderAssetCode: string;
}

export interface IBaseQuote {
  id: string;
  state: QuoteState;
  senderWalletAddress: string;
  senderWalletAddressId: string;
  createdAt: Date;

  /**
   * Remote quote route. Fixed when the quote is created, absent for a local
   * quote.
   */
  route?: IQuoteRoute;
}

export interface IPendingQuote extends IBaseQuote {
  state: 'PENDING';
  debitAmount?: bigint;
  receiveAmount?: bigint;
}

export interface ICompletedQuote extends IBaseQuote {
  state: 'COMPLETED';
  expiresAt: Date;
  debitAmount: bigint;
  receiveAmount: bigint;
  exchangeRate: number;
}

export interface IFailedQuote extends IBaseQuote {
  state: 'FAILED';
  errorName: string;
  message: string;
}

export type IQuote = IPendingQuote | ICompletedQuote | IFailedQuote;

/** Fields every payment has (local or remote). */
interface IBaseSentPayment {
  id: string;
  state: SentPaymentState;
  senderWalletAddress: string;
  senderWalletAddressId: string;
  paymentIntentId: string;
  assetCode: string;
  assetScale: number;
  createdAt: Date;
  debitAmount: bigint;
  sentAmount: bigint;
  quoteId?: string;
  grantId?: string;
  cancelledAt?: Date;
  cancelReason?: string;
  metadata?: Record<string, unknown>;
}

export interface ILocalSentPayment extends IBaseSentPayment {
  destination: 'LOCAL';
  /** Computed at creation, so never unknown. */
  receiveAmount: bigint;
}

export interface IRemoteSentPayment extends IBaseSentPayment {
  destination: 'REMOTE';
  /** The peer this payment routes through. */
  peerId: string;
  /** Null when the payment was created without a quote, which fixes only the debit side. */
  receiveAmount: bigint | null;
  /** Set when the payment is prepared. */
  ledgerTransferId?: string;
  /** Set when the payment is prepared. */
  expiresAt?: Date;
  /** Set when the payment is rejected, expires or fails. */
  failReason?: string;
}

/**
 * A payment the domain operates on. `destination` is inherited from the parent
 * intent and never changes, which is what makes it safe to discriminate on:
 * there is no transition that could drop an arm's fields.
 */
export type ISentPayment = ILocalSentPayment | IRemoteSentPayment;

export function isRemoteSentPayment(
  payment: ISentPayment
): payment is IRemoteSentPayment {
  return payment.destination === 'REMOTE';
}

/**
 * A payment as it is stored and read back out. Carries no `destination` — that
 * is the parent intent's fact, supplied when the domain object is hydrated —
 * so reads which do not need domain behaviour can use this shape directly.
 */
export interface IStoredSentPayment extends IBaseSentPayment {
  peerId?: string;
  receiveAmount: bigint | null;
  ledgerTransferId?: string;
  expiresAt?: Date;
  failReason?: string;
}

export interface IInboundPayment {
  id: string;
  state: InboundPaymentState;
  paymentIntentId: string;
  packetId: string;
  peerId: string;
  peerAssetCode: string;
  peerAssetScale: number;
  sourceAmount: bigint;
  receiveAmount: bigint;
  createdAt: Date;
  expiresAt?: Date;
  ledgerTransferId: string;
  failReason?: string;
  /** Opaque id of the STREAM stream the packet paid into, when it named one. */
  streamRef?: string;
}

/**
 * An inbound packet refused for a reason that may pass, such as no FX rate.
 * ILP rejected it, so it must not be taken when its event comes again.
 */
export interface IRefusedInboundPacket {
  paymentIntentId: string;
  packetId: string;
  peerId: string;
  /** The payment id of the delivery that was refused. */
  inboundPaymentId: string;
  refusal: Pick<
    InboundPaymentValidationFailedPayload,
    'errorName' | 'errorType' | 'message' | 'overIncomingAmount'
  >;
  createdAt: Date;
}

/** A stream's side of a payment intent, in the payment intent's asset. */
export interface IStreamTotals {
  totalReceived: bigint;
  /** Absent when the payment intent has no `incomingAmount`. */
  receiveMax?: bigint;
}

export interface IPaymentIntent {
  id: string;
  receiverWalletAddressId?: string;
  receiverWalletAddress?: string;
  state: PaymentIntentState;
  destination: PaymentIntentDestination;
  assetCode: string;
  assetScale: number;
  createdAt: Date;
  expiresAt: Date;
  incomingAmount: bigint | null;
  receivedAmount: bigint;
  quotes: IQuote[];
  sentPayments: ISentPayment[];
  inboundPayments: IInboundPayment[];
  destinationIlpAddress?: string;
  remoteUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface ILocalPaymentIntent extends IPaymentIntent {
  destination: 'LOCAL';
  receiverWalletAddressId: string;
  receiverWalletAddress: string;
}

export interface IRemotePaymentIntent extends IPaymentIntent {
  destination: 'REMOTE';
  remoteUrl: string;
  receiverWalletAddressId?: string;
  receiverWalletAddress?: string;
}

export interface IWalletAddress {
  id: string;
  isActive: boolean;
  assetCode: string;
  assetScale: number;
}

export type IFxRateRequest =
  | { peerId: string; sourceAssetCode: string }
  | { peerId: string; destinationAssetCode: string }
  | { sourceAssetCode: string; destinationAssetCode: string };

export interface IPeer {
  peerId: string;
  assetCode: string;
  assetScale: number;
}

export interface IPalService {
  getWalletAddresses(ids: string[]): Promise<IWalletAddress[]>;
  // The peer a packet to `destination` goes to, or null if none matches.
  getPeerForIlpDestination(destination: string): Promise<IPeer | null>;
  getPeerById(peerId: string): Promise<IPeer | null>;
  getRates(request: IFxRateRequest): Promise<number | null>;
}

/**
 * STREAM credentials for a remote incoming payment.
 *
 * The two fields are one unit: `sharedSecret` is derived from the connection
 * token encoded in `destinationIlpAddress`. The OP server mints a new token
 * per fetch, so mixing an address and a secret from different responses gives
 * the receiver a packet it cannot decrypt.
 */
export interface IRemoteStreamCredentials {
  destinationIlpAddress: string;
  sharedSecret: string;
}

export type IRemotePaymentIntentDetails = Omit<
  IRemotePaymentIntent & IRemoteStreamCredentials,
  'expiresAt'
> & {
  expiresAt?: Date;
};

export interface IRemotePaymentIntentService {
  fetchPaymentIntent(url: string): Promise<IRemotePaymentIntentDetails>;
}

/** Page opts for this bounded context's lists, which scope by wallet address. */
export interface IPaymentPageOpts extends IPageOpts {
  walletAddressId?: string;
}

export interface IPaymentIntentRepository {
  storeMany(paymentIntents: IPaymentIntent[]): Promise<void>;
  storeCompletedPaymentIntents(
    paymentIntents: { id: string; state: PaymentIntentState }[]
  ): Promise<void>;
  fetchByIds(
    ids: string[],
    destination?: PaymentIntentDestination
  ): Promise<Omit<IPaymentIntent, 'sentPayments' | 'inboundPayments'>[]>;
  fetchByIdsWithPayments(
    ids: string[],
    destination?: PaymentIntentDestination
  ): Promise<IPaymentIntent[]>;
  fetchIdsByRemoteUrls(
    urls: string[]
  ): Promise<Array<{ id: string; remoteUrl: string }>>;
  /** Keyset-paginated payment intents, filterable by receiverWalletAddressId. */
  fetchPaymentIntentsPage(
    opts: IPaymentPageOpts,
    destination?: PaymentIntentDestination
  ): Promise<IPage<Omit<IPaymentIntent, 'sentPayments' | 'inboundPayments'>>>;
  /**
   * Keyset-paginated sent payments, filterable by senderWalletAddressId and/or
   * paymentIntentId. Returns stored rows rather than domain objects: this read
   * does not join the parent intents.
   */
  fetchSentPaymentsPage(
    opts: IPaymentPageOpts & { paymentIntentId?: string }
  ): Promise<IPage<IStoredSentPayment>>;
  storeQuotes(paymentIntents: IPaymentIntent[]): Promise<void>;
  storeSentPayments(
    paymentUpdates: { paymentIds: string[]; paymentIntent: IPaymentIntent }[]
  ): Promise<void>;
  storeInboundPayments(
    inboundPaymentUpdates: {
      inboundPaymentIds: string[];
      paymentIntent: IPaymentIntent;
    }[]
  ): Promise<void>;
  fetchRefusedInboundPackets(
    packets: Pick<
      IRefusedInboundPacket,
      'paymentIntentId' | 'packetId' | 'peerId'
    >[]
  ): Promise<IRefusedInboundPacket[]>;
  /** Keeps the first refusal of a packet that is stored twice. */
  storeRefusedInboundPackets(packets: IRefusedInboundPacket[]): Promise<void>;
  storeAcceptedInboundPayments(
    inboundPaymentUpdates: {
      inboundPayments: {
        id: string;
        state: InboundPaymentState;
        ledgerTransferId: string;
      }[];
    }[]
  ): Promise<void>;
  storeFailedInboundPayments(
    inboundPaymentUpdates: {
      inboundPayments: {
        id: string;
        state: InboundPaymentState;
        failReason?: string;
      }[];
    }[]
  ): Promise<void>;
  storeFulfilledInboundPayments(
    inboundPaymentUpdates: {
      inboundPayments: { id: string; state: InboundPaymentState }[];
    }[]
  ): Promise<void>;
  storeFinalizedInboundPayments(
    inboundPaymentUpdates: {
      paymentIntent: {
        id: string;
        receivedAmount: bigint;
        state: PaymentIntentState;
      };
      inboundPayments: { id: string; state: InboundPaymentState }[];
    }[]
  ): Promise<void>;
  storeCompletedLocalPayments(
    paymentUpdates: {
      paymentIntent: {
        id: string;
        receivedAmount: bigint;
        state: PaymentIntentState;
      };
      sentPayments: {
        id: string;
        state: SentPaymentState;
        sentAmount: bigint;
      }[];
    }[]
  ): Promise<void>;
  storeCancelledPayments(
    paymentUpdates: {
      sentPayments: {
        id: string;
        state: SentPaymentState;
        cancelledAt: Date;
        cancelReason?: string;
      }[];
    }[]
  ): Promise<void>;
  storeApprovedRemotePayments(
    paymentUpdates: {
      sentPayments: { id: string; state: SentPaymentState }[];
    }[]
  ): Promise<void>;
  storeSendingRemotePayments(
    paymentUpdates: {
      sentPayments: {
        id: string;
        state: SentPaymentState;
        ledgerTransferId: string;
        expiresAt: Date;
      }[];
    }[]
  ): Promise<void>;
  storeFailedRemotePayments(
    paymentUpdates: {
      sentPayments: {
        id: string;
        state: SentPaymentState;
        failReason?: string;
      }[];
    }[]
  ): Promise<void>;
  storeConfirmedRemotePayments(
    paymentUpdates: {
      sentPayments: { id: string; state: SentPaymentState }[];
    }[]
  ): Promise<void>;
  storeRejectedRemotePayments(
    paymentUpdates: {
      sentPayments: {
        id: string;
        state: SentPaymentState;
        failReason?: string;
        // What the payment sent before a packet failed (RZB-2).
        sentAmount: bigint;
      }[];
    }[]
  ): Promise<void>;
  storeExpiredPaymentIntents(
    paymentIntents: { id: string; state: PaymentIntentState }[]
  ): Promise<void>;
  storeExpiredRemotePayments(
    paymentUpdates: {
      sentPayments: {
        id: string;
        state: SentPaymentState;
        failReason?: string;
      }[];
    }[]
  ): Promise<void>;
  /** Ids of CREATED intents whose expiresAt is at or before `now`, oldest first. */
  fetchExpiredPaymentIntentIds(now: Date, limit: number): Promise<string[]>;
  /** Ids of SENDING remote payments whose expiresAt is at or before `now`, with their intent ids, oldest first. */
  fetchExpiredSentPaymentIds(
    now: Date,
    limit: number
  ): Promise<{ paymentIntentId: string; paymentId: string }[]>;
  storeCompletedRemotePayments(
    paymentUpdates: {
      paymentIntent: {
        id: string;
        receivedAmount: bigint;
        state: PaymentIntentState;
      };
      sentPayments: {
        id: string;
        state: SentPaymentState;
        sentAmount: bigint;
      }[];
    }[]
  ): Promise<void>;
}
