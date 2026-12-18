import {
  DuplicatePaymentIdError,
  IncomingAmountExceededError,
  InvalidPaymentAmountError,
  InvalidPaymentIntentError,
  InvalidPaymentIntentExpiryError,
  InvalidQuoteAmountError,
  InvalidQuoteIdError,
  InvalidQuoteStateError,
  MissingFxRateError,
  PaymentIntentExpired,
  PaymentIntentInvalidState,
  PaymentInvalidStateError,
  PaymentNotFoundError,
  QuoteExpiredError
} from './errors';
import {
  IBaseQuote,
  ICompletedQuote,
  IPendingQuote,
  IPaymentIntent,
  ISentPayment,
  ILocalSentPayment,
  IRemoteSentPayment,
  IQuote,
  IQuoteRoute,
  IInboundPayment,
  IStreamTotals,
  PaymentIntentDestination,
  PaymentIntentState,
  SentPaymentState,
  QuoteState,
  InboundPaymentState
} from './interfaces';

const MAX_PAYMENT_INTENT_EXPIRY_MS = 1000 * 60 * 60 * 24 * 30; // 30 days
const QUOTE_EXPIRY_MS = 1000 * 60 * 10;
// How long a remote payment has to send, as a Dassie payment gets (RZB-2).
// The packetizing sender sends it in packets until then, and it ends partly
// paid if it hasn't sent all of it by then. Each packet lives far less.
export const DEFAULT_REMOTE_PAYMENT_SEND_TIMEOUT_MS = 10 * 60 * 1000;
// A remote payment expires this long after its send deadline. A fulfill
// that reaches the connector just before the deadline still has to cross
// Kafka to Payments, and should land before the expiry check does.
export const PAYMENT_EXPIRY_GRACE_MS = 5_000;
export const PAYMENT_EXPIRED_REASON = 'Payment expired before it was fulfilled';
// An inbound payment needs at least this long before its packet expires to be
// validated or accepted, so the fulfill can still reach the sender in time.
export const INBOUND_FULFILL_MARGIN_MS = 1_000;
/**
 * How long an ending intent waits for packets it accepted to be credited or to
 * fail. Normally that takes a moment, but a packet whose ledger commit failed
 * never gets there.
 */
export const UNCREDITED_WAIT_MS = 30_000;

type QuoteRequest = {
  debitAmount?: bigint;
  receiveAmount?: bigint;
};

type QuoteOutcome =
  | { state: 'PENDING' }
  | {
      state: 'COMPLETED';
      debitAmount: bigint;
      receiveAmount: bigint;
      exchangeRate: number;
      expiresAt: Date;
    }
  | { state: 'FAILED'; errorName: string; message: string };

class Quote implements IBaseQuote {
  private _id: string;
  private _senderWalletAddress: string;
  private _senderWalletAddressId: string;
  private _createdAt: Date;
  private _route: IQuoteRoute | undefined;
  private _request: QuoteRequest;
  private _outcome: QuoteOutcome;

  private constructor(args: {
    id: string;
    senderWalletAddress: string;
    senderWalletAddressId: string;
    createdAt: Date;
    route: IQuoteRoute | undefined;
    request: QuoteRequest;
    outcome: QuoteOutcome;
  }) {
    this._id = args.id;
    this._senderWalletAddress = args.senderWalletAddress;
    this._senderWalletAddressId = args.senderWalletAddressId;
    this._createdAt = args.createdAt;
    this._route = args.route;
    this._request = args.request;
    this._outcome = args.outcome;
  }

  static createPending(args: {
    id: string;
    senderWalletAddress: string;
    senderWalletAddressId: string;
    createdAt: Date;
    route?: IQuoteRoute;
    request?: QuoteRequest;
  }): Quote {
    return new Quote({
      ...args,
      route: args.route,
      request: args.request ?? {},
      outcome: { state: 'PENDING' }
    });
  }

  static fromObject(obj: IQuote): Quote {
    const base = {
      id: obj.id,
      senderWalletAddress: obj.senderWalletAddress,
      senderWalletAddressId: obj.senderWalletAddressId,
      createdAt: obj.createdAt ?? new Date(),
      route: obj.route,
      request:
        obj.state === 'PENDING'
          ? { debitAmount: obj.debitAmount, receiveAmount: obj.receiveAmount }
          : {}
    };

    if (obj.state === 'COMPLETED') {
      return new Quote({
        ...base,
        outcome: {
          state: 'COMPLETED',
          debitAmount: obj.debitAmount,
          receiveAmount: obj.receiveAmount,
          exchangeRate: obj.exchangeRate,
          expiresAt: obj.expiresAt
        }
      });
    }
    if (obj.state === 'FAILED') {
      return new Quote({
        ...base,
        outcome: {
          state: 'FAILED',
          errorName: obj.errorName,
          message: obj.message
        }
      });
    }
    return new Quote({ ...base, outcome: { state: 'PENDING' } });
  }

  private _base() {
    return {
      id: this._id,
      senderWalletAddress: this._senderWalletAddress,
      senderWalletAddressId: this._senderWalletAddressId,
      createdAt: this._createdAt,
      route: this._route
    };
  }

  private _assertPending(): void {
    if (this._outcome.state !== 'PENDING') {
      throw new InvalidQuoteStateError(
        `Quote ${this._id} is not in PENDING state, cannot complete`
      );
    }
  }

  complete(args: {
    debitAmount: bigint;
    receiveAmount: bigint;
    exchangeRate: number;
    paymentIntentExpiresAt: Date;
  }): ICompletedQuote {
    this._assertPending();
    const { debitAmount, receiveAmount, exchangeRate, paymentIntentExpiresAt } =
      args;
    const outcome = {
      state: 'COMPLETED' as const,
      debitAmount,
      receiveAmount,
      exchangeRate,
      expiresAt: new Date(
        Math.min(paymentIntentExpiresAt.getTime(), Date.now() + QUOTE_EXPIRY_MS)
      )
    };
    this._outcome = outcome;
    return { ...this._base(), ...outcome };
  }

  completeRemote(args: {
    receiveAmountValue: bigint;
    probeSourceAmount?: bigint;
    fxRate?: number;
    paymentIntentExpiresAt: Date;
  }): ICompletedQuote {
    this._assertPending();

    if (!this._route) {
      throw new InvalidQuoteStateError(
        `Quote ${this._id} has no route; cannot complete as remote`
      );
    }
    // After an F08 the answered probe was smaller than the first, and the
    // rate is what arrived for what that probe sent (RZB-2).
    if (args.probeSourceAmount !== undefined) {
      if (args.probeSourceAmount <= 0n) {
        throw new InvalidQuoteStateError(
          `Quote ${this._id} probe amount must be positive`
        );
      }
      this._route = { ...this._route, sourceAmount: args.probeSourceAmount };
    }
    const { peerAssetCode, sourceAmount, senderAssetCode } = this._route;
    const { debitAmount: requestedDebit, receiveAmount: requestedReceive } =
      this._request;

    const { receiveAmountValue, fxRate, paymentIntentExpiresAt } = args;
    const peerToReceiverRate =
      Number(receiveAmountValue) / Number(sourceAmount);
    const isCrossAsset = senderAssetCode !== peerAssetCode;

    let computedDebit: bigint;
    let computedReceive: bigint;

    if (!isCrossAsset) {
      if (requestedDebit) {
        computedDebit = requestedDebit;
        computedReceive = BigInt(
          Math.floor(Number(requestedDebit) * peerToReceiverRate)
        );
      } else if (requestedReceive !== undefined) {
        computedReceive = requestedReceive;
        computedDebit = BigInt(
          Math.ceil(Number(requestedReceive) / peerToReceiverRate)
        );
      } else {
        throw new InvalidQuoteStateError(
          `Pending quote ${this._id} must have debit or receive amount`
        );
      }
    } else {
      if (fxRate == null) {
        throw new MissingFxRateError(
          `Cross-asset quote ${this._id} requires an fxRate (sender: ${senderAssetCode}, peer: ${peerAssetCode})`
        );
      }
      if (requestedDebit) {
        computedDebit = requestedDebit;
        computedReceive = BigInt(
          Math.floor(Number(requestedDebit) * fxRate * peerToReceiverRate)
        );
      } else if (requestedReceive !== undefined) {
        computedReceive = requestedReceive;
        computedDebit = BigInt(
          Math.ceil(
            Number(requestedReceive) * (1 / peerToReceiverRate) * fxRate
          )
        );
      } else {
        throw new InvalidQuoteStateError(
          `Pending quote ${this._id} must have debit or receive amount`
        );
      }
    }

    const exchangeRate = Number(computedReceive) / Number(computedDebit);

    const outcome = {
      state: 'COMPLETED' as const,
      debitAmount: computedDebit,
      receiveAmount: computedReceive,
      exchangeRate,
      expiresAt: new Date(
        Math.min(paymentIntentExpiresAt.getTime(), Date.now() + QUOTE_EXPIRY_MS)
      )
    };
    this._outcome = outcome;
    return { ...this._base(), ...outcome };
  }

  fail(args: { errorName: string; message: string }): void {
    if (this._outcome.state !== 'PENDING') {
      throw new InvalidQuoteStateError(
        `Quote ${this._id} is not in PENDING state, cannot fail`
      );
    }
    this._outcome = {
      state: 'FAILED',
      errorName: args.errorName,
      message: args.message
    };
  }

  toObject(): IQuote {
    const base = this._base();

    if (this._outcome.state === 'COMPLETED') {
      const { debitAmount, receiveAmount, exchangeRate, expiresAt } =
        this._outcome;
      return {
        ...base,
        state: 'COMPLETED',
        debitAmount,
        receiveAmount,
        exchangeRate,
        expiresAt
      };
    }
    if (this._outcome.state === 'FAILED') {
      const { errorName, message } = this._outcome;
      return { ...base, state: 'FAILED', errorName, message };
    }
    return {
      ...base,
      state: 'PENDING',
      debitAmount: this._request.debitAmount,
      receiveAmount: this._request.receiveAmount
    };
  }

  get id(): string {
    return this._id;
  }

  get state(): QuoteState {
    return this._outcome.state;
  }

  get senderWalletAddress(): string {
    return this._senderWalletAddress;
  }

  get senderWalletAddressId(): string {
    return this._senderWalletAddressId;
  }

  get createdAt(): Date {
    return this._createdAt;
  }

  get peerId(): string | undefined {
    return this._route?.peerId;
  }
}

type BaseSentPaymentArgs = {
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
  cancelledAt?: Date;
  cancelReason?: string;
  grantId?: string;
  metadata?: Record<string, unknown>;
};

/** Fields and transitions shared by every payment, whatever it routes over. */
abstract class BaseSentPayment {
  protected _id: string;
  protected _senderWalletAddress: string;
  protected _senderWalletAddressId: string;
  protected _paymentIntentId: string;
  protected _assetCode: string;
  protected _assetScale: number;
  protected _createdAt: Date;
  protected _debitAmount: bigint;
  protected _quoteId?: string;
  protected _state: SentPaymentState;
  protected _sentAmount: bigint;
  protected _cancelledAt?: Date;
  protected _cancelReason?: string;
  protected _grantId?: string;
  protected _metadata?: Record<string, unknown>;

  protected constructor(args: BaseSentPaymentArgs) {
    this._id = args.id;
    this._state = args.state;
    this._senderWalletAddress = args.senderWalletAddress;
    this._senderWalletAddressId = args.senderWalletAddressId;
    this._paymentIntentId = args.paymentIntentId;
    this._assetCode = args.assetCode;
    this._assetScale = args.assetScale;
    this._createdAt = args.createdAt;
    this._debitAmount = args.debitAmount;
    this._sentAmount = args.sentAmount;
    this._quoteId = args.quoteId;
    this._cancelledAt = args.cancelledAt;
    this._cancelReason = args.cancelReason;
    this._grantId = args.grantId;
    this._metadata = args.metadata;
  }

  abstract get destination(): PaymentIntentDestination;
  abstract get receiveAmount(): bigint | null;
  abstract toObject(): ISentPayment;

  /** Cancellable whatever it routes over, until it is settled. */
  cancel(reason?: string): void {
    if (this._state === 'CANCELLED') {
      throw new PaymentInvalidStateError(
        `Payment ${this._id} is already cancelled`
      );
    }
    if (this._state === 'COMPLETED') {
      throw new PaymentInvalidStateError(
        `Payment ${this._id} is already complete`
      );
    }
    this._state = 'CANCELLED';
    this._cancelledAt = new Date();
    if (reason) {
      this._cancelReason = reason;
    }
  }

  protected _baseObject() {
    return {
      id: this._id,
      state: this._state,
      senderWalletAddress: this._senderWalletAddress,
      senderWalletAddressId: this._senderWalletAddressId,
      paymentIntentId: this._paymentIntentId,
      assetCode: this._assetCode,
      assetScale: this._assetScale,
      createdAt: this._createdAt,
      debitAmount: this._debitAmount,
      sentAmount: this._sentAmount,
      quoteId: this._quoteId,
      cancelledAt: this._cancelledAt,
      cancelReason: this._cancelReason,
      grantId: this._grantId,
      metadata: this._metadata
    };
  }

  get id(): string {
    return this._id;
  }

  get state(): SentPaymentState {
    return this._state;
  }

  get quoteId(): string | undefined {
    return this._quoteId;
  }

  get grantId(): string | undefined {
    return this._grantId;
  }

  get senderWalletAddressId(): string {
    return this._senderWalletAddressId;
  }

  get senderWalletAddress(): string {
    return this._senderWalletAddress;
  }

  get assetCode(): string {
    return this._assetCode;
  }

  get assetScale(): number {
    return this._assetScale;
  }

  get debitAmount(): bigint {
    return this._debitAmount;
  }

  get sentAmount(): bigint {
    return this._sentAmount;
  }

  get createdAt(): Date {
    return this._createdAt;
  }

  get metadata(): Record<string, unknown> | undefined {
    return this._metadata;
  }
}

/**
 * A payment to an intent this instance also holds. It settles in one step, so
 * it has no peer and its receiveAmount is known from the outset.
 */
class LocalSentPayment extends BaseSentPayment {
  private _receiveAmount: bigint;

  private constructor(args: BaseSentPaymentArgs & { receiveAmount: bigint }) {
    super(args);
    this._receiveAmount = args.receiveAmount;
  }

  static create(args: {
    id: string;
    senderWalletAddress: string;
    senderWalletAddressId: string;
    paymentIntentId: string;
    assetCode: string;
    assetScale: number;
    debitAmount: bigint;
    receiveAmount: bigint;
    quoteId?: string;
    createdAt?: Date;
    grantId?: string;
    metadata?: Record<string, unknown>;
  }): LocalSentPayment {
    return new LocalSentPayment({
      ...args,
      state: 'CREATED',
      createdAt: args.createdAt ?? new Date(),
      sentAmount: 0n
    });
  }

  static fromObject(obj: ILocalSentPayment): LocalSentPayment {
    return new LocalSentPayment(obj);
  }

  get destination(): PaymentIntentDestination {
    return 'LOCAL';
  }

  get receiveAmount(): bigint {
    return this._receiveAmount;
  }

  complete(): { debitAmount: bigint; receiveAmount: bigint } {
    if (this._state === 'CANCELLED') {
      throw new PaymentInvalidStateError(`Payment ${this._id} was cancelled`);
    }
    if (this._state === 'COMPLETED') {
      throw new PaymentInvalidStateError(
        `Payment ${this._id} is already completed`
      );
    }
    this._sentAmount += this._debitAmount;
    this._state = 'COMPLETED';
    return {
      debitAmount: this._debitAmount,
      receiveAmount: this._receiveAmount
    };
  }

  toObject(): ILocalSentPayment {
    return {
      ...this._baseObject(),
      destination: 'LOCAL',
      receiveAmount: this._receiveAmount
    };
  }
}

/**
 * A payment to an intent held by another instance. It routes through a peer
 * and settles over several steps, so it carries the peer, the ledger transfer
 * and a failure reason, and its receiveAmount is unknown until the peer
 * reports it.
 */
class RemoteSentPayment extends BaseSentPayment {
  private _peerId: string;
  private _receiveAmount: bigint | null;
  private _ledgerTransferId?: string;
  private _expiresAt?: Date;
  private _failReason?: string;

  private constructor(
    args: BaseSentPaymentArgs & {
      peerId: string;
      receiveAmount: bigint | null;
      ledgerTransferId?: string;
      expiresAt?: Date;
      failReason?: string;
    }
  ) {
    super(args);
    this._peerId = args.peerId;
    this._receiveAmount = args.receiveAmount;
    this._ledgerTransferId = args.ledgerTransferId;
    this._expiresAt = args.expiresAt;
    this._failReason = args.failReason;
  }

  static create(args: {
    id: string;
    senderWalletAddress: string;
    senderWalletAddressId: string;
    paymentIntentId: string;
    assetCode: string;
    assetScale: number;
    debitAmount: bigint;
    receiveAmount: bigint | null;
    peerId: string;
    quoteId?: string;
    createdAt?: Date;
    grantId?: string;
    metadata?: Record<string, unknown>;
  }): RemoteSentPayment {
    return new RemoteSentPayment({
      ...args,
      state: 'CREATED',
      createdAt: args.createdAt ?? new Date(),
      sentAmount: 0n
    });
  }

  static fromObject(obj: IRemoteSentPayment): RemoteSentPayment {
    return new RemoteSentPayment(obj);
  }

  get destination(): PaymentIntentDestination {
    return 'REMOTE';
  }

  get peerId(): string {
    return this._peerId;
  }

  get receiveAmount(): bigint | null {
    return this._receiveAmount;
  }

  get ledgerTransferId(): string | undefined {
    return this._ledgerTransferId;
  }

  get failReason(): string | undefined {
    return this._failReason;
  }

  get expiresAt(): Date | undefined {
    return this._expiresAt;
  }

  approveRemoteSend(): void {
    if (this._state !== 'CREATED') {
      throw new PaymentInvalidStateError(
        `Payment ${this._id} cannot be approved for remote send from state ${this._state}`
      );
    }
    this._state = 'PROCESSING';
  }

  prepare(ledgerTransferId: string, expiresAt: Date): void {
    if (this._state !== 'PROCESSING') {
      throw new PaymentInvalidStateError(
        `Payment ${this._id} cannot be prepared from state ${this._state}`
      );
    }
    this._state = 'SENDING';
    this._ledgerTransferId = ledgerTransferId;
    this._expiresAt = expiresAt;
  }

  /**
   * SENDING → EXPIRED. Any other state is left alone: the expiry check races
   * ILP's answer, so finding the payment already settled is expected. Returns
   * whether the payment expired.
   */
  expire(): boolean {
    if (this._state !== 'SENDING') {
      return false;
    }
    this._state = 'EXPIRED';
    this._failReason = PAYMENT_EXPIRED_REASON;
    return true;
  }

  failRemote(reason?: string): void {
    if (
      this._state !== 'PROCESSING' &&
      this._state !== 'REJECTED' &&
      this._state !== 'EXPIRED'
    ) {
      throw new PaymentInvalidStateError(
        `Payment ${this._id} cannot fail from state ${this._state}`
      );
    }
    this._state = 'FAILED';
    if (reason) {
      this._failReason = reason;
    }
  }

  completeRemote(): { debitAmount: bigint; receiveAmount: bigint | null } {
    if (this._state !== 'CONFIRMED') {
      throw new PaymentInvalidStateError(
        `Payment ${this._id} cannot complete from state ${this._state}`
      );
    }
    this._sentAmount += this._debitAmount;
    this._state = 'COMPLETED';
    return {
      debitAmount: this._debitAmount,
      receiveAmount: this._receiveAmount
    };
  }

  confirm(): void {
    if (this._state !== 'SENDING') {
      throw new PaymentInvalidStateError(
        `Payment ${this._id} cannot be confirmed from state ${this._state}`
      );
    }
    this._state = 'CONFIRMED';
  }

  // `sentAmount` is what the payment's fulfilled packets sent before one
  // failed (RZB-2). The ledger keeps it, and the payment fails with it.
  reject(reason?: string, sentAmount: bigint = 0n): void {
    if (this._state !== 'SENDING') {
      throw new PaymentInvalidStateError(
        `Payment ${this._id} cannot be rejected from state ${this._state}`
      );
    }
    if (sentAmount < 0n || sentAmount > this._debitAmount) {
      throw new PaymentInvalidStateError(
        `Payment ${this._id} cannot have sent ${sentAmount} of ${this._debitAmount}`
      );
    }
    this._state = 'REJECTED';
    this._sentAmount = sentAmount;
    if (reason) {
      this._failReason = reason;
    }
  }

  toObject(): IRemoteSentPayment {
    return {
      ...this._baseObject(),
      destination: 'REMOTE',
      peerId: this._peerId,
      receiveAmount: this._receiveAmount,
      ledgerTransferId: this._ledgerTransferId,
      expiresAt: this._expiresAt,
      failReason: this._failReason
    };
  }
}

type SentPayment = LocalSentPayment | RemoteSentPayment;

class InboundPayment {
  private _id: string;
  private _state: InboundPaymentState;
  private _paymentIntentId: string;
  private _packetId: string;
  private _peerId: string;
  private _peerAssetCode: string;
  private _peerAssetScale: number;
  private _sourceAmount: bigint;
  private _receiveAmount: bigint;
  private _createdAt: Date;
  private _expiresAt?: Date;
  private _ledgerTransferId: string;
  private _failReason?: string;
  private _streamRef?: string;

  private constructor(args: IInboundPayment) {
    this._id = args.id;
    this._state = args.state;
    this._paymentIntentId = args.paymentIntentId;
    this._packetId = args.packetId;
    this._peerId = args.peerId;
    this._peerAssetCode = args.peerAssetCode;
    this._peerAssetScale = args.peerAssetScale;
    this._sourceAmount = args.sourceAmount;
    this._receiveAmount = args.receiveAmount;
    this._createdAt = args.createdAt;
    this._expiresAt = args.expiresAt;
    this._ledgerTransferId = args.ledgerTransferId;
    this._failReason = args.failReason;
    this._streamRef = args.streamRef;
  }

  static create(args: {
    id: string;
    paymentIntentId: string;
    packetId: string;
    peerId: string;
    peerAssetCode: string;
    peerAssetScale: number;
    sourceAmount: bigint;
    receiveAmount: bigint;
    expiresAt?: Date;
    streamRef?: string;
    ledgerTransferId: string;
  }): InboundPayment {
    return new InboundPayment({
      ...args,
      state: 'VALIDATED',
      createdAt: new Date()
    });
  }

  static fromObject(obj: IInboundPayment): InboundPayment {
    return new InboundPayment(obj);
  }

  /** Whether less than the fulfill margin is left before the packet expires. */
  isTooLateToFulfill(now: Date): boolean {
    return (
      this._expiresAt !== undefined &&
      this._expiresAt.getTime() - now.getTime() < INBOUND_FULFILL_MARGIN_MS
    );
  }

  /** VALIDATED → ACCEPTED. Any other state is left alone. Returns whether it changed. */
  accept(): boolean {
    if (this._state !== 'VALIDATED') {
      return false;
    }
    this._state = 'ACCEPTED';
    return true;
  }

  /** ACCEPTED → FULFILLED. Already FULFILLED or FINALIZED is left alone. Returns whether it changed. */
  markFulfilled(): boolean {
    if (this._state === 'FULFILLED' || this._state === 'FINALIZED') {
      return false;
    }
    if (this._state !== 'ACCEPTED') {
      throw new PaymentInvalidStateError(
        `Inbound payment ${this._id} cannot be marked fulfilled from state ${this._state}`
      );
    }
    this._state = 'FULFILLED';
    return true;
  }

  /** VALIDATED or ACCEPTED → FAILED. Already FAILED is left alone. Returns whether it changed. */
  fail(reason?: string): boolean {
    if (this._state === 'FAILED') {
      return false;
    }
    if (this._state !== 'VALIDATED' && this._state !== 'ACCEPTED') {
      throw new PaymentInvalidStateError(
        `Inbound payment ${this._id} cannot fail from state ${this._state}`
      );
    }
    this._state = 'FAILED';
    if (reason) {
      this._failReason = reason;
    }
    return true;
  }

  /** FULFILLED → FINALIZED. Already FINALIZED is left alone. Returns whether it changed. */
  finalize(): boolean {
    if (this._state === 'FINALIZED') {
      return false;
    }
    if (this._state !== 'FULFILLED') {
      throw new PaymentInvalidStateError(
        `Inbound payment ${this._id} cannot be finalized from state ${this._state}`
      );
    }
    this._state = 'FINALIZED';
    return true;
  }

  toObject(): IInboundPayment {
    return {
      id: this._id,
      state: this._state,
      paymentIntentId: this._paymentIntentId,
      packetId: this._packetId,
      peerId: this._peerId,
      peerAssetCode: this._peerAssetCode,
      peerAssetScale: this._peerAssetScale,
      sourceAmount: this._sourceAmount,
      receiveAmount: this._receiveAmount,
      createdAt: this._createdAt,
      expiresAt: this._expiresAt,
      ledgerTransferId: this._ledgerTransferId,
      failReason: this._failReason,
      streamRef: this._streamRef
    };
  }

  get id(): string {
    return this._id;
  }

  get state(): InboundPaymentState {
    return this._state;
  }

  get receiveAmount(): bigint {
    return this._receiveAmount;
  }

  get packetId(): string {
    return this._packetId;
  }

  get peerId(): string {
    return this._peerId;
  }

  get streamRef(): string | undefined {
    return this._streamRef;
  }

  /** Validated, and neither accepted nor failed. */
  get isInFlight(): boolean {
    return this._state === 'VALIDATED';
  }

  /** Received, but not yet credited to the intent's `receivedAmount`. */
  get isAwaitingCredit(): boolean {
    return this._state === 'ACCEPTED' || this._state === 'FULFILLED';
  }
}

export class PaymentIntent implements IPaymentIntent {
  private _id: string;
  private _receiverWalletAddressId: string | undefined;
  private _receiverWalletAddress: string | undefined;
  private _state: PaymentIntentState;
  private _destination: PaymentIntentDestination;
  private _assetCode: string;
  private _assetScale: number;
  private _createdAt: Date;
  private _expiresAt: Date;
  private _incomingAmount: bigint | null;
  private _receivedAmount: bigint;
  private _quotes: Quote[] = [];
  private _sentPayments: SentPayment[] = [];
  private _inboundPayments: InboundPayment[] = [];
  private _destinationIlpAddress: string | undefined;
  private _remoteUrl: string | undefined;
  private _metadata: Record<string, unknown> | undefined;
  private _completionDueAt: Date | undefined;
  private _completionRequestId: string | undefined;

  private constructor(
    id: string,
    receiverWalletAddressId: string | undefined,
    receiverWalletAddress: string | undefined,
    destination: PaymentIntentDestination,
    assetCode: string,
    assetScale: number,
    createdAt: Date,
    expiresAt: Date,
    incomingAmount: bigint | null = null,
    receivedAmount: bigint = 0n,
    state: PaymentIntentState = PaymentIntentState.CREATED,
    quotes: Quote[] = [],
    sentPayments: SentPayment[] = [],
    inboundPayments: InboundPayment[] = [],
    destinationIlpAddress?: string,
    remoteUrl?: string,
    metadata?: Record<string, unknown>,
    completionDueAt?: Date,
    completionRequestId?: string
  ) {
    this._id = id;
    this._receiverWalletAddressId = receiverWalletAddressId;
    this._receiverWalletAddress = receiverWalletAddress;
    this._destination = destination;
    this._assetCode = assetCode;
    this._assetScale = assetScale;

    this._incomingAmount = incomingAmount;
    this._receivedAmount = receivedAmount;
    this._state = state;
    this._quotes = quotes;
    this._sentPayments = sentPayments;
    this._inboundPayments = inboundPayments;

    this._createdAt = createdAt;
    this._expiresAt = expiresAt;
    this._destinationIlpAddress = destinationIlpAddress;
    this._remoteUrl = remoteUrl;
    this._metadata = metadata;
    this._completionDueAt = completionDueAt;
    this._completionRequestId = completionRequestId;
  }

  static create(
    id: string,
    receiverWalletAddressId: string | undefined,
    receiverWalletAddress: string | undefined,
    destination: PaymentIntentDestination,
    assetCode: string,
    assetScale: number,
    expiresAt: string | null,
    incomingAmount: bigint | null = null,
    receivedAmount: bigint = 0n,
    destinationIlpAddress?: string,
    remoteUrl?: string,
    metadata?: Record<string, unknown>,
    state: PaymentIntentState = PaymentIntentState.CREATED
  ): PaymentIntent {
    if (destination === 'LOCAL' && !receiverWalletAddressId) {
      throw new InvalidPaymentIntentError(
        'receiverWalletAddressId is required for LOCAL payment intents'
      );
    }

    if (destination === 'LOCAL' && !receiverWalletAddress) {
      throw new InvalidPaymentIntentError(
        'receiverWalletAddress is required for LOCAL payment intents'
      );
    }

    const createdAt = new Date();

    const resolvedExpiresAt = expiresAt
      ? new Date(expiresAt)
      : new Date(Date.now() + MAX_PAYMENT_INTENT_EXPIRY_MS);

    if (resolvedExpiresAt.getTime() <= Date.now()) {
      throw new InvalidPaymentIntentExpiryError(
        'expiresAt must be in the future'
      );
    }
    if (
      resolvedExpiresAt.getTime() >
      Date.now() + MAX_PAYMENT_INTENT_EXPIRY_MS
    ) {
      throw new InvalidPaymentIntentExpiryError(
        'expiresAt must be within 30 days'
      );
    }

    return new PaymentIntent(
      id,
      receiverWalletAddressId,
      receiverWalletAddress,
      destination,
      assetCode,
      assetScale,
      createdAt,
      resolvedExpiresAt,
      incomingAmount,
      receivedAmount,
      state,
      undefined,
      undefined,
      undefined,
      destinationIlpAddress,
      remoteUrl,
      metadata
    );
  }

  static fromObject(obj: IPaymentIntent): PaymentIntent {
    return new PaymentIntent(
      obj.id,
      obj.receiverWalletAddressId,
      obj.receiverWalletAddress,
      obj.destination,
      obj.assetCode,
      obj.assetScale,
      obj.createdAt,
      obj.expiresAt,
      obj.incomingAmount,
      obj.receivedAmount,
      obj.state,
      obj.quotes.map((q) => Quote.fromObject(q)),
      obj.sentPayments.map((p) =>
        p.destination === 'LOCAL'
          ? LocalSentPayment.fromObject(p)
          : RemoteSentPayment.fromObject(p)
      ),
      obj.inboundPayments.map((rp) => InboundPayment.fromObject(rp)),
      obj.destinationIlpAddress,
      obj.remoteUrl,
      obj.metadata,
      obj.completionDueAt,
      obj.completionRequestId
    );
  }

  toObject(): IPaymentIntent {
    return {
      id: this._id,
      receiverWalletAddressId: this._receiverWalletAddressId,
      receiverWalletAddress: this._receiverWalletAddress,
      state: this._state,
      destination: this._destination,
      assetCode: this._assetCode,
      assetScale: this._assetScale,
      createdAt: this._createdAt,
      expiresAt: this._expiresAt,
      incomingAmount: this._incomingAmount,
      receivedAmount: this._receivedAmount,
      quotes: this._quotes.map((q) => q.toObject()),
      sentPayments: this._sentPayments.map((p) => p.toObject()),
      inboundPayments: this._inboundPayments.map((rp) => rp.toObject()),
      completionDueAt: this._completionDueAt,
      completionRequestId: this._completionRequestId,
      destinationIlpAddress: this._destinationIlpAddress,
      remoteUrl: this._remoteUrl,
      metadata: this._metadata
    };
  }

  addLocalQuote(args: {
    id: string;
    receiveAmount?: bigint;
    debitAmount?: bigint;
    exchangeRate: number;
    senderWalletAddress: {
      id: string;
      address: string;
      assetCode: string;
      assetScale: number;
    };
    createdAt?: Date;
  }): ICompletedQuote {
    const {
      id,
      debitAmount,
      receiveAmount,
      senderWalletAddress,
      exchangeRate: unscaledExchangeRate,
      createdAt
    } = args;

    if (this.state !== 'CREATED') {
      throw new PaymentIntentInvalidState(
        `Payment intent is in an invalid state for quoting: ${this.state}`
      );
    }

    this._assertNotCompleting();

    if (this.isExpired) {
      throw new PaymentIntentExpired(
        `Payment intent is expired at: ${this.expiresAt.toISOString()}`
      );
    }

    if (this._quotes.find((q) => q.id === id)) {
      throw new InvalidQuoteIdError(
        `Duplicate quote id ${id} exists for ${this.id} payment intent`
      );
    }

    let quoteReceiveAmount: bigint;
    let quoteDebitAmount: bigint;

    const scaleDiff = this.assetScale - senderWalletAddress.assetScale;
    const exchangeRate = unscaledExchangeRate * 10 ** scaleDiff;

    if (debitAmount) {
      quoteReceiveAmount = BigInt(
        Math.floor(Number(debitAmount) * exchangeRate)
      );
      quoteDebitAmount = debitAmount;
    } else if (receiveAmount) {
      quoteDebitAmount = BigInt(
        Math.ceil(Number(receiveAmount) / exchangeRate)
      );
      quoteReceiveAmount = receiveAmount;
    } else if (this.incomingAmount) {
      quoteDebitAmount = BigInt(
        Math.ceil(Number(this.incomingAmount) / exchangeRate)
      );
      quoteReceiveAmount = this.incomingAmount;
    } else {
      throw new InvalidQuoteAmountError(
        'Quote request must have debitAmount, receiveAmount, or the payment intent must have an incomingAmount'
      );
    }

    const quote = Quote.createPending({
      id,
      senderWalletAddress: senderWalletAddress.address,
      senderWalletAddressId: senderWalletAddress.id,
      createdAt: createdAt ?? new Date()
    });
    const completed = quote.complete({
      debitAmount: quoteDebitAmount,
      receiveAmount: quoteReceiveAmount,
      exchangeRate,
      paymentIntentExpiresAt: this.expiresAt
    });
    this._quotes.push(quote);
    return completed;
  }

  addPendingRemoteQuote(args: {
    id: string;
    senderWalletAddress: {
      id: string;
      address: string;
      assetCode: string;
      assetScale: number;
    };
    peerId: string;
    peerAssetCode: string;
    peerAssetScale: number;
    sourceAmount: bigint;
    debitAmount?: bigint;
    receiveAmount?: bigint;
    createdAt?: Date;
  }): IPendingQuote {
    const {
      id,
      senderWalletAddress,
      peerId,
      peerAssetCode,
      peerAssetScale,
      sourceAmount,
      debitAmount,
      createdAt
    } = args;
    const senderAssetCode = senderWalletAddress.assetCode;
    const receiveAmount =
      args.receiveAmount ?? this._incomingAmount ?? undefined;

    if (this.state !== 'CREATED') {
      throw new PaymentIntentInvalidState(
        `Payment intent is in an invalid state for quoting: ${this.state}`
      );
    }

    this._assertNotCompleting();

    if (this.isExpired) {
      throw new PaymentIntentExpired(
        `Payment intent is expired at: ${this.expiresAt.toISOString()}`
      );
    }

    if (this._quotes.find((quote) => quote.id === id)) {
      throw new InvalidQuoteIdError(
        `Duplicate quote id ${id} exists for ${this.id} payment intent`
      );
    }

    if (!debitAmount && !receiveAmount) {
      throw new InvalidQuoteAmountError(
        'Pending remote quote must have debitAmount or receiveAmount'
      );
    }

    const quote = Quote.createPending({
      id,
      senderWalletAddress: senderWalletAddress.address,
      senderWalletAddressId: senderWalletAddress.id,
      createdAt: createdAt ?? new Date(),
      route: {
        peerId,
        peerAssetCode,
        peerAssetScale,
        sourceAmount,
        senderAssetCode
      },
      request: { debitAmount, receiveAmount }
    });
    this._quotes.push(quote);
    return quote.toObject() as IPendingQuote;
  }

  completeRemoteQuote(args: {
    id: string;
    receiveAmountValue: bigint;
    probeSourceAmount?: bigint;
    fxRate?: number;
  }): ICompletedQuote {
    const { id, receiveAmountValue, probeSourceAmount, fxRate } = args;

    const quote = this._quotes.find((q) => q.id === id);
    if (!quote) {
      throw new InvalidQuoteIdError(
        `Quote ${id} not found for ${this.id} payment intent`
      );
    }

    if (this.isExpired) {
      throw new PaymentIntentExpired(
        `Payment intent is expired at: ${this.expiresAt.toISOString()}`
      );
    }

    return quote.completeRemote({
      receiveAmountValue,
      probeSourceAmount,
      fxRate,
      paymentIntentExpiresAt: this.expiresAt
    });
  }

  failRemoteQuote(args: {
    id: string;
    errorName: string;
    message: string;
  }): void {
    const { id, errorName, message } = args;

    const quote = this._quotes.find((q) => q.id === id);
    if (!quote) {
      throw new InvalidQuoteIdError(
        `Quote ${id} not found for ${this.id} payment intent`
      );
    }

    quote.fail({ errorName, message });
  }

  /** Converts an amount denominated in the peer's asset into this intent's asset. */
  convertPeerAmount(args: {
    sourceAmount: bigint;
    peerAssetCode: string;
    peerAssetScale: number;
    fxRate?: number;
  }): bigint {
    const { sourceAmount, peerAssetCode, peerAssetScale, fxRate } = args;
    if (peerAssetCode === this._assetCode) {
      const scaleDiff = this._assetScale - peerAssetScale;
      if (scaleDiff === 0) return sourceAmount;
      return BigInt(Math.floor(Number(sourceAmount) * 10 ** scaleDiff));
    }
    if (fxRate == null) {
      throw new MissingFxRateError(
        `Cross-asset inbound quote for ${this.id} requires an fxRate (peer: ${peerAssetCode}, intent: ${this._assetCode})`
      );
    }
    const scaleDiff = this._assetScale - peerAssetScale;
    return BigInt(Math.floor(Number(sourceAmount) * fxRate * 10 ** scaleDiff));
  }

  /**
   * Adds a payment against a local intent. The amounts come from a completed
   * quote when `quoteId` is given; otherwise from `debitAmount`, converted at
   * the intra-ASE rate; otherwise from the intent's own `incomingAmount`. One
   * of the three must be available.
   */
  addLocalPayment(args: {
    id: string;
    quoteId?: string;
    grantId?: string;
    senderWalletAddress: {
      id: string;
      address: string;
      assetCode: string;
      assetScale: number;
    };
    exchangeRate: number;
    debitAmount?: bigint;
    createdAt?: Date;
    metadata?: Record<string, unknown>;
  }): ILocalSentPayment {
    if (this._destination !== 'LOCAL') {
      throw new PaymentIntentInvalidState(
        'Payment intent destination must be local'
      );
    }

    const {
      id,
      senderWalletAddress,
      quoteId,
      grantId,
      debitAmount,
      exchangeRate: unscaledExchangeRate,
      createdAt,
      metadata
    } = args;

    if (this.state !== 'CREATED') {
      throw new PaymentIntentInvalidState(
        `Payment intent is in an invalid state for payment: ${this.state}`
      );
    }

    this._assertNotCompleting();

    if (this.isExpired) {
      throw new PaymentIntentExpired(
        `Payment intent is expired at: ${this.expiresAt.toISOString()}`
      );
    }

    if (this._sentPayments.find((payment) => payment.id === id)) {
      throw new DuplicatePaymentIdError(
        `Duplicate payment id ${id} exists for ${this.id} payment intent`
      );
    }

    let paymentReceiveAmount: bigint;
    let paymentDebitAmount: bigint;

    const scaleDiff = this.assetScale - senderWalletAddress.assetScale;
    const exchangeRate = unscaledExchangeRate * 10 ** scaleDiff;

    // NOTE: do we want to subtract the already receivedAmount from the payment?
    if (quoteId) {
      const quote = this.quotes.find((quote) => quote.id === quoteId);
      if (!quote) {
        throw new InvalidQuoteIdError(
          `Could not find ${quoteId} quote for ${this.id} payment intent`
        );
      }

      // TODO: do we want to make this a requirement? ie, does it matter if we "re-use" a quote?
      if (
        this._sentPayments.find(
          (payment) =>
            payment.quoteId === quoteId && payment.state === 'COMPLETED'
        )
      ) {
        throw new InvalidQuoteStateError(
          `Already consumed quote ${quoteId} for payment ${id}`
        );
      }

      if (quote.senderWalletAddressId !== senderWalletAddress.id) {
        throw new InvalidQuoteStateError(
          `Invalid sender wallet address for quote ${quoteId}`
        );
      }

      if (quote.state !== 'COMPLETED') {
        throw new InvalidQuoteStateError(
          `Quote ${quoteId} is not completed for payment creation`
        );
      }

      if (quote.expiresAt.getTime() <= Date.now()) {
        throw new QuoteExpiredError(
          `Quote expired for payment creation against payment intent: ${this.id}`
        );
      }

      paymentDebitAmount = quote.debitAmount;
      paymentReceiveAmount = quote.receiveAmount;
    } else if (debitAmount) {
      paymentDebitAmount = debitAmount;
      paymentReceiveAmount = BigInt(
        Math.floor(Number(debitAmount) * exchangeRate)
      );
    } else if (this.incomingAmount) {
      paymentDebitAmount = BigInt(
        Math.ceil(Number(this.incomingAmount) / exchangeRate)
      );
      paymentReceiveAmount = this.incomingAmount;
    } else {
      throw new InvalidPaymentAmountError(
        'Payment request must have debitAmount or quoteId, or the payment intent must have an incomingAmount'
      );
    }

    const payment = LocalSentPayment.create({
      id,
      senderWalletAddress: senderWalletAddress.address,
      senderWalletAddressId: senderWalletAddress.id,
      paymentIntentId: this.id,
      assetCode: senderWalletAddress.assetCode,
      assetScale: senderWalletAddress.assetScale,
      debitAmount: paymentDebitAmount,
      receiveAmount: paymentReceiveAmount,
      quoteId,
      createdAt,
      grantId,
      metadata
    });

    this._sentPayments.push(payment);
    return payment.toObject();
  }

  /** Shared invariants for adding any remote payment to this intent. */
  private _assertCanAddRemotePayment(paymentId: string): void {
    if (this._destination !== 'REMOTE') {
      throw new PaymentIntentInvalidState(
        'Payment intent destination must be remote'
      );
    }

    if (this.state !== 'CREATED') {
      throw new PaymentIntentInvalidState(
        `Payment intent is in an invalid state for payment: ${this.state}`
      );
    }

    if (this.isExpired) {
      throw new PaymentIntentExpired(
        `Payment intent is expired at: ${this.expiresAt.toISOString()}`
      );
    }

    if (this._sentPayments.find((payment) => payment.id === paymentId)) {
      throw new DuplicatePaymentIdError(
        `Duplicate payment id ${paymentId} exists for ${this.id} payment intent`
      );
    }
  }

  private _assertQuoteRoute(quote: IQuote): IQuoteRoute {
    if (!quote.route) {
      throw new InvalidQuoteStateError(
        `Quote ${quote.id} has no route; cannot create a remote payment from it`
      );
    }
    return quote.route;
  }

  private _findPayment(id: string): SentPayment {
    const payment = this._sentPayments.find((p) => p.id === id);
    if (!payment) {
      throw new PaymentNotFoundError(
        `Payment ${id} not found for ${this.id} payment intent`
      );
    }
    return payment;
  }

  /** Narrows to the remote lifecycle, which the remote transitions require. */
  private _findRemotePayment(id: string): RemoteSentPayment {
    const payment = this._findPayment(id);
    if (!(payment instanceof RemoteSentPayment)) {
      throw new PaymentInvalidStateError(
        `Payment ${id} is not a remote payment`
      );
    }
    return payment;
  }

  /** Narrows to the local lifecycle, which settles in a single step. */
  private _findLocalPayment(id: string): LocalSentPayment {
    const payment = this._findPayment(id);
    if (!(payment instanceof LocalSentPayment)) {
      throw new PaymentInvalidStateError(
        `Payment ${id} is not a local payment`
      );
    }
    return payment;
  }

  /**
   * Adds a remote payment without a quote (fixed-send). The caller provides
   * the debit amount and the peer resolved from the intent's destination ILP
   * address (a quote would otherwise have bound the peer). The receive amount
   * remains unknown (`null`) because the receiver's conversion rate cannot be
   * known without a quote probe.
   */
  addRemotePayment(args: {
    id: string;
    senderWalletAddress: {
      id: string;
      address: string;
      assetCode: string;
      assetScale: number;
    };
    debitAmount: bigint;
    peerId: string;
    createdAt?: Date;
    grantId?: string;
    metadata?: Record<string, unknown>;
  }): IRemoteSentPayment {
    const {
      id,
      senderWalletAddress,
      debitAmount,
      peerId,
      createdAt,
      grantId,
      metadata
    } = args;

    this._assertCanAddRemotePayment(id);

    const payment = RemoteSentPayment.create({
      id,
      senderWalletAddress: senderWalletAddress.address,
      senderWalletAddressId: senderWalletAddress.id,
      paymentIntentId: this.id,
      assetCode: senderWalletAddress.assetCode,
      assetScale: senderWalletAddress.assetScale,
      debitAmount,
      receiveAmount: null,
      createdAt,
      grantId,
      metadata,
      peerId
    });

    this._sentPayments.push(payment);
    return payment.toObject();
  }

  /** Adds a remote payment whose amounts come from a completed quote. */
  addRemotePaymentFromQuote(args: {
    id: string;
    quoteId: string;
    senderWalletAddress: {
      id: string;
      address: string;
      assetCode: string;
      assetScale: number;
    };
    createdAt?: Date;
    grantId?: string;
    metadata?: Record<string, unknown>;
  }): IRemoteSentPayment {
    const { id, quoteId, senderWalletAddress, createdAt, grantId, metadata } =
      args;

    this._assertCanAddRemotePayment(id);

    const quote = this.quotes.find((q) => q.id === quoteId);
    if (!quote) {
      throw new InvalidQuoteIdError(
        `Could not find ${quoteId} quote for ${this.id} payment intent`
      );
    }

    if (quote.senderWalletAddressId !== senderWalletAddress.id) {
      throw new InvalidQuoteStateError(
        `Invalid sender wallet address for quote ${quoteId}`
      );
    }

    if (quote.state !== 'COMPLETED') {
      throw new InvalidQuoteStateError(
        `Quote ${quoteId} is not completed for payment creation`
      );
    }

    if (quote.expiresAt.getTime() <= Date.now()) {
      throw new QuoteExpiredError(
        `Quote expired for payment creation against payment intent: ${this.id}`
      );
    }

    if (
      this._sentPayments.find(
        (payment) =>
          payment.quoteId === quoteId && payment.state !== 'CANCELLED'
      )
    ) {
      throw new InvalidQuoteStateError(
        `Already consumed quote ${quoteId} for payment ${id}`
      );
    }

    const payment = RemoteSentPayment.create({
      id,
      senderWalletAddress: senderWalletAddress.address,
      senderWalletAddressId: senderWalletAddress.id,
      paymentIntentId: this.id,
      assetCode: senderWalletAddress.assetCode,
      assetScale: senderWalletAddress.assetScale,
      debitAmount: quote.debitAmount,
      receiveAmount: quote.receiveAmount,
      quoteId,
      createdAt,
      grantId,
      metadata,
      // remote quote should always have peerId
      peerId: this._assertQuoteRoute(quote).peerId
    });

    this._sentPayments.push(payment);
    return payment.toObject();
  }

  approveRemotePaymentSend(args: { id: string }): IRemoteSentPayment {
    const { id } = args;

    if (this._destination !== 'REMOTE') {
      throw new PaymentIntentInvalidState(
        'Payment intent destination must be remote'
      );
    }

    if (this.state !== 'CREATED') {
      throw new PaymentIntentInvalidState(
        `Payment intent is in an invalid state for payment: ${this.state}`
      );
    }

    if (this.isExpired) {
      throw new PaymentIntentExpired(
        `Payment intent is expired at: ${this.expiresAt.toISOString()}`
      );
    }

    const payment = this._findRemotePayment(id);

    payment.approveRemoteSend();
    return payment.toObject();
  }

  /**
   * PROCESSING → SENDING and set expiry
   @returns The prepared remote payment and the deadline its send must meet:
   `sendTimeoutMs` from now, and never past the intent's expiry.
   */
  prepareRemotePayment(args: {
    id: string;
    ledgerTransferId: string;
    now?: Date;
    sendTimeoutMs?: number;
  }): { payment: IRemoteSentPayment; sendDeadline: Date } {
    const {
      id,
      ledgerTransferId,
      now = new Date(),
      sendTimeoutMs = DEFAULT_REMOTE_PAYMENT_SEND_TIMEOUT_MS
    } = args;

    const payment = this._findRemotePayment(id);

    const sendDeadline = new Date(
      Math.min(now.getTime() + sendTimeoutMs, this._expiresAt.getTime())
    );
    payment.prepare(
      ledgerTransferId,
      new Date(sendDeadline.getTime() + PAYMENT_EXPIRY_GRACE_MS)
    );
    return { payment: payment.toObject(), sendDeadline };
  }

  /**
   * CREATED → EXPIRED. Left alone when it has ended or is completing, and while
   * packets it accepted are not credited yet, for at most `UNCREDITED_WAIT_MS`:
   * the total reported when it expires is final. It takes no new packets
   * meanwhile, because its expiry has passed.
   * @returns `true` if the intent was successfully expired; otherwise, `false`.
   */
  expire(now: Date = new Date()): boolean {
    if (this._state !== 'CREATED' || this.isCompleting) {
      return false;
    }
    const waitUntil = this._expiresAt.getTime() + UNCREDITED_WAIT_MS;
    if (this.uncreditedPaymentIds.length > 0 && now.getTime() < waitUntil) {
      return false;
    }
    this._state = 'EXPIRED';
    return true;
  }

  expireRemotePayment(args: { id: string }): {
    expired: boolean;
    payment: IRemoteSentPayment;
  } {
    const { id } = args;

    const payment = this._findRemotePayment(id);

    const expired = payment.expire();
    return { expired, payment: payment.toObject() };
  }

  failRemotePayment(args: { id: string; reason?: string }): IRemoteSentPayment {
    const { id, reason } = args;

    const payment = this._findRemotePayment(id);

    payment.failRemote(reason);
    return payment.toObject();
  }

  confirmRemotePayment(args: { id: string }): IRemoteSentPayment {
    const { id } = args;

    const payment = this._findRemotePayment(id);

    payment.confirm();
    return payment.toObject();
  }

  rejectRemotePayment(args: {
    id: string;
    reason?: string;
    sentAmount?: bigint;
  }): IRemoteSentPayment {
    const { id, reason, sentAmount } = args;

    const payment = this._findRemotePayment(id);

    payment.reject(reason, sentAmount);
    return payment.toObject();
  }

  /**
   * CREATED → COMPLETED, for the client that asked with `requestId`. With
   * packets not credited yet the intent is left completing instead, and
   * completes when the last of them is credited or fails.
   */
  complete(args: { requestId?: string; now?: Date } = {}): void {
    const { requestId, now = new Date() } = args;

    if (this.state !== 'CREATED') {
      throw new PaymentIntentInvalidState(
        `Payment intent is in an invalid state for completion: ${this.state}`
      );
    }

    if (this.isCompleting) {
      this._completionRequestId ??= requestId;
      return;
    }

    if (this.isExpired) {
      throw new PaymentIntentExpired(
        `Payment intent is expired at: ${this.expiresAt.toISOString()}`
      );
    }

    if (this._destination !== 'LOCAL') {
      throw new PaymentIntentInvalidState(
        'Payment intent destination must be local to complete it'
      );
    }

    this._completionRequestId = requestId;
    this._completeOnceCredited(now);
  }

  /**
   * Completes a completing intent once no packet is left to credit, or once it
   * has waited long enough for them. Any other intent is left alone.
   */
  finishCompletion(now: Date = new Date()): void {
    if (!this.isCompleting || this._completionDueAt === undefined) {
      return;
    }
    if (now.getTime() >= this._completionDueAt.getTime()) {
      this._state = 'COMPLETED';
      return;
    }
    this._completeIfCredited();
  }

  // Ignores the time limit: when one packet is credited late, the credits of
  // the others may be right behind it. Only `finishCompletion` gives up on them.
  private _completeIfCredited(): void {
    if (this.isCompleting && this.uncreditedPaymentIds.length === 0) {
      this._state = 'COMPLETED';
    }
  }

  private _completeOnceCredited(now: Date): void {
    this._completionDueAt = new Date(now.getTime() + UNCREDITED_WAIT_MS);
    this._completeIfCredited();
  }

  private _assertNotCompleting(): void {
    if (this.isCompleting) {
      throw new PaymentIntentInvalidState(
        `Payment intent ${this.id} is completing`
      );
    }
  }

  completeRemotePayment(args: { id: string }): IRemoteSentPayment {
    const { id } = args;

    const payment = this._findRemotePayment(id);

    const { receiveAmount } = payment.completeRemote();
    // Quoteless payments have no receiveAmount. The receiver's ASE must determine that.
    if (receiveAmount !== null) {
      this._receivedAmount += receiveAmount;
    }

    return payment.toObject();
  }

  completeLocalPayment(args: { id: string }): ILocalSentPayment {
    const { id } = args;

    if (this.state !== 'CREATED') {
      throw new PaymentIntentInvalidState(
        `Payment intent is in an invalid state for payment: ${this.state}`
      );
    }

    this._assertNotCompleting();

    if (this.isExpired) {
      throw new PaymentIntentExpired(
        `Payment intent is expired at: ${this.expiresAt.toISOString()}`
      );
    }

    const payment = this._findLocalPayment(id);

    // TODO: determine if we want to allow paying more than the incomingAmount.
    // For now, the logic is that we allow overpaying the incomingAmount once.

    const { receiveAmount } = payment.complete();
    this._receivedAmount += receiveAmount;

    if (this.isIncomingAmountMet) {
      this._completeOnceCredited(new Date());
    }
    return payment.toObject();
  }

  addInboundPayment(args: {
    id: string;
    packetId: string;
    peerId: string;
    peerAssetCode: string;
    peerAssetScale: number;
    sourceAmount: bigint;
    fxRate?: number;
    expiresAt?: Date;
    streamRef?: string;
    ledgerTransferId: string;
  }): IInboundPayment {
    const {
      id,
      packetId,
      peerId,
      peerAssetCode,
      peerAssetScale,
      fxRate,
      ledgerTransferId
    } = args;

    if (this._destination !== 'LOCAL') {
      throw new PaymentIntentInvalidState(
        'Payment intent destination must be local to receive a payment'
      );
    }

    if (this.state !== 'CREATED') {
      throw new PaymentIntentInvalidState(
        `Payment intent is in an invalid state for receiving payment: ${this.state}`
      );
    }

    this._assertNotCompleting();

    if (this.isExpired) {
      throw new PaymentIntentExpired(
        `Payment intent is expired at: ${this.expiresAt.toISOString()}`
      );
    }

    if (this._inboundPayments.find((rp) => rp.id === id)) {
      throw new DuplicatePaymentIdError(
        `Duplicate inbound payment id ${id} exists for ${this.id} payment intent`
      );
    }

    // A redelivered packet comes with a new payment id, and must not be
    // refused for the room its own first delivery took.
    if (
      this._inboundPayments.find(
        (rp) => rp.peerId === peerId && rp.packetId === packetId
      )
    ) {
      throw new DuplicatePaymentIdError(
        `Packet ${packetId} from peer ${peerId} already has an inbound payment for ${this.id} payment intent`
      );
    }

    if (args.sourceAmount <= 0n) {
      throw new InvalidPaymentAmountError(
        `Inbound payment ${id} must have a positive sourceAmount`
      );
    }

    const receiveAmount = this.convertPeerAmount({
      sourceAmount: args.sourceAmount,
      peerAssetCode,
      peerAssetScale,
      fxRate
    });

    const lacking = this._lacking();
    if (lacking !== null) {
      const room = lacking - this._sumInbound((inbound) => inbound.isInFlight);
      if (receiveAmount > room) {
        throw new IncomingAmountExceededError(
          `Inbound payment ${id} of ${receiveAmount} would take payment intent ${this.id} past its incomingAmount: ${room} left`,
          receiveAmount
        );
      }
    }

    const inboundPayment = InboundPayment.create({
      id,
      paymentIntentId: this.id,
      packetId,
      peerId,
      peerAssetCode,
      peerAssetScale,
      sourceAmount: args.sourceAmount,
      receiveAmount,
      expiresAt: args.expiresAt,
      streamRef: args.streamRef,
      ledgerTransferId
    });

    this._inboundPayments.push(inboundPayment);
    return inboundPayment.toObject();
  }

  /**
   * What to tell a STREAM sender about its stream. `receiveMax` leaves out what
   * other streams have in flight, so a stream is never offered room a packet
   * would be refused for. The stream's own packets in flight are not taken off:
   * its sender already counts them against the room.
   */
  streamTotals(streamRef: string): IStreamTotals {
    const totalReceived = this._sumInbound(
      (inbound) =>
        inbound.streamRef === streamRef &&
        (inbound.isAwaitingCredit || inbound.state === 'FINALIZED')
    );
    const lacking = this._lacking();
    if (lacking === null) {
      return { totalReceived };
    }
    const heldByOthers = this._sumInbound(
      (inbound) => inbound.isInFlight && inbound.streamRef !== streamRef
    );
    const room = lacking > heldByOthers ? lacking - heldByOthers : 0n;
    return { totalReceived, receiveMax: totalReceived + room };
  }

  /**
   * `incomingAmount` less what was received, or null when there is none. An
   * ACCEPTED payment counts as received: its fulfill goes out before the
   * payment is finalized into `receivedAmount`.
   */
  private _lacking(): bigint | null {
    if (this._incomingAmount === null) {
      return null;
    }
    const lacking =
      this._incomingAmount -
      this._receivedAmount -
      this._sumInbound((inbound) => inbound.isAwaitingCredit);
    return lacking > 0n ? lacking : 0n;
  }

  private _sumInbound(matches: (inbound: InboundPayment) => boolean): bigint {
    return this._inboundPayments.reduce(
      (sum, inbound) => (matches(inbound) ? sum + inbound.receiveAmount : sum),
      0n
    );
  }

  /**
   * VALIDATED → ACCEPTED, or → FAILED when the intent can no longer receive or
   * the packet expires too soon to fulfill. Any other state is left alone.
   */
  acceptInboundPayment(args: { id: string; now?: Date }): {
    outcome: 'ACCEPTED' | 'FAILED' | 'UNCHANGED';
    inboundPayment: IInboundPayment;
  } {
    const { id, now = new Date() } = args;

    const inboundPayment = this._findInboundPayment(id);
    if (inboundPayment.state !== 'VALIDATED') {
      return {
        outcome: 'UNCHANGED',
        inboundPayment: inboundPayment.toObject()
      };
    }

    let refusal: string | undefined;
    if (this._state !== 'CREATED') {
      refusal = `Payment intent ${this.id} is ${this._state}`;
    } else if (this.isCompleting) {
      refusal = `Payment intent ${this.id} is completing`;
    } else if (this._expiresAt.getTime() < now.getTime()) {
      // The expiry check has not marked it yet, but will report its total.
      refusal = `Payment intent ${this.id} is expired at: ${this._expiresAt.toISOString()}`;
    } else if (inboundPayment.isTooLateToFulfill(now)) {
      refusal = `Inbound payment ${id} expires too soon to fulfill`;
    }

    if (refusal) {
      inboundPayment.fail(refusal);
      return { outcome: 'FAILED', inboundPayment: inboundPayment.toObject() };
    }

    inboundPayment.accept();
    return { outcome: 'ACCEPTED', inboundPayment: inboundPayment.toObject() };
  }

  failInboundPayment(args: { id: string; reason?: string }): {
    failed: boolean;
    inboundPayment: IInboundPayment;
  } {
    const inboundPayment = this._findInboundPayment(args.id);
    const failed = inboundPayment.fail(args.reason);
    if (failed) {
      this._completeIfCredited();
    }
    return { failed, inboundPayment: inboundPayment.toObject() };
  }

  markInboundPaymentFulfilled(args: { id: string }): {
    fulfilled: boolean;
    inboundPayment: IInboundPayment;
  } {
    const inboundPayment = this._findInboundPayment(args.id);
    const fulfilled = inboundPayment.markFulfilled();
    return { fulfilled, inboundPayment: inboundPayment.toObject() };
  }

  /**
   * FULFILLED → FINALIZED, and credits the intent, which completes if it is now
   * fully paid or was waiting for this credit. An intent that has ended is
   * credited too, because the money arrived, but its state stays as reported.
   */
  finalizeInboundPayment(args: { id: string }): {
    finalized: boolean;
    inboundPayment: IInboundPayment;
  } {
    const inboundPayment = this._findInboundPayment(args.id);
    const finalized = inboundPayment.finalize();
    if (finalized) {
      this._receivedAmount += inboundPayment.receiveAmount;
      if (this.isCompleting) {
        this._completeIfCredited();
      } else if (this._state === 'CREATED' && this.isIncomingAmountMet) {
        this._completeOnceCredited(new Date());
      }
    }
    return { finalized, inboundPayment: inboundPayment.toObject() };
  }

  /** The payment a validate command already added, if it is still VALIDATED. */
  findValidatedInboundPayment(args: {
    id: string;
    packetId: string;
    peerId: string;
  }): IInboundPayment | undefined {
    return this._inboundPayments
      .find(
        (inbound) =>
          inbound.state === 'VALIDATED' &&
          inbound.id === args.id &&
          inbound.packetId === args.packetId &&
          inbound.peerId === args.peerId
      )
      ?.toObject();
  }

  private _findInboundPayment(id: string): InboundPayment {
    const inboundPayment = this._inboundPayments.find((rp) => rp.id === id);
    if (!inboundPayment) {
      throw new PaymentNotFoundError(
        `Inbound payment ${id} not found for ${this.id} payment intent`
      );
    }
    return inboundPayment;
  }

  cancelPayment(args: { id: string; reason?: string }): SentPayment {
    const { id, reason } = args;

    // cancel() is on the base: cancellable whatever it routes over
    const payment = this._findPayment(id);

    payment.cancel(reason);

    return payment;
  }

  get id(): string {
    return this._id;
  }

  get receiverWalletAddressId(): string | undefined {
    return this._receiverWalletAddressId;
  }

  get receiverWalletAddress(): string | undefined {
    return this._receiverWalletAddress;
  }

  get state(): PaymentIntentState {
    return this._state;
  }

  get destination(): PaymentIntentDestination {
    return this._destination;
  }

  get assetCode(): string {
    return this._assetCode;
  }

  get assetScale(): number {
    return this._assetScale;
  }

  get createdAt(): Date {
    return this._createdAt;
  }

  get expiresAt(): Date {
    return this._expiresAt;
  }

  get isExpired(): boolean {
    return this._expiresAt.getTime() < Date.now();
  }

  /** To complete, but waiting for packets to be credited. Takes no new money. */
  get isCompleting(): boolean {
    return this._state === 'CREATED' && this._completionDueAt !== undefined;
  }

  get completionDueAt(): Date | undefined {
    return this._completionDueAt;
  }

  get completionRequestId(): string | undefined {
    return this._completionRequestId;
  }

  /** Ids of the inbound payments received but not credited yet. */
  get uncreditedPaymentIds(): string[] {
    return this._inboundPayments
      .filter((inbound) => inbound.isAwaitingCredit)
      .map((inbound) => inbound.id);
  }

  private get isIncomingAmountMet(): boolean {
    return (
      this._incomingAmount !== null &&
      this._receivedAmount >= this._incomingAmount
    );
  }

  get incomingAmount(): bigint | null {
    return this._incomingAmount;
  }

  get receivedAmount(): bigint {
    return this._receivedAmount;
  }

  get quotes(): IQuote[] {
    return this._quotes.map((q) => q.toObject());
  }

  get sentPayments(): ISentPayment[] {
    return this._sentPayments.map((p) => p.toObject());
  }

  /** Only the payments routing through a peer, for the remote transitions. */
  get remoteSentPayments(): IRemoteSentPayment[] {
    const remote: IRemoteSentPayment[] = [];
    for (const payment of this._sentPayments) {
      if (payment instanceof RemoteSentPayment) {
        remote.push(payment.toObject());
      }
    }
    return remote;
  }

  get inboundPayments(): IInboundPayment[] {
    return this._inboundPayments.map((rp) => rp.toObject());
  }

  get destinationIlpAddress(): string | undefined {
    return this._destinationIlpAddress;
  }

  get remoteUrl(): string | undefined {
    return this._remoteUrl;
  }

  get metadata(): Record<string, unknown> | undefined {
    return this._metadata;
  }
}
