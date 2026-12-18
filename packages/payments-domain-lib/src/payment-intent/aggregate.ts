import { getErrorDetails, ILogger, IMessage } from 'common-types-lib';
import {
  IFxRateRequest,
  IPalService,
  IPeer,
  ISentPayment,
  isRemoteSentPayment,
  IRemoteSentPayment,
  IPaymentIntent,
  IPaymentIntentRepository,
  IRemotePaymentIntentService,
  IRemoteStreamCredentials,
  PaymentIntentDestination,
  PaymentIntentState,
  SentPaymentState,
  InboundPaymentState,
  IWalletAddress,
  QuoteState,
  ICompletedQuote,
  IQuote,
  ILocalPaymentIntent,
  IInboundPayment
} from './interfaces';
import { PAYMENT_EXPIRED_REASON, PaymentIntent } from './entity';
import {
  CreatePaymentIntentCmd,
  CompletePaymentIntentCmd,
  CreateQuoteCmd,
  CreatePaymentCmd,
  ApprovePaymentCmd,
  CancelPaymentCmd,
  CompleteRemoteQuoteCmd,
  FailRemoteQuoteCmd,
  CalculateRemoteQuoteCmd,
  PrepareRemotePaymentCmd,
  FailRemotePaymentCmd,
  ConfirmRemotePaymentCmd,
  RejectRemotePaymentCmd,
  CompleteRemotePaymentCmd,
  ValidateInboundPaymentCmd,
  AcceptInboundPaymentCmd,
  FailInboundPaymentCmd,
  MarkInboundPaymentFulfilledCmd,
  FinalizeInboundPaymentCmd,
  ExpirePaymentIntentCmd,
  FinishPaymentIntentCompletionCmd,
  ExpireRemotePaymentCmd
} from '../commands';
import {
  IncomingAmountExceededError,
  CannotCreateDuplicatePaymentIntentError,
  WalletAddressNotFoundError,
  WalletAddressInactiveError,
  PaymentIntentNotFoundError,
  PaymentNotFoundError,
  RatesError,
  MissingDestinationIlpAddressError,
  PeerNotFoundError,
  InvalidPaymentAmountError,
  InvalidPaymentIntentError,
  InvalidQuoteStateError,
  InvalidQuoteIdError,
  DuplicatePaymentIdError
} from './errors';
import {
  QuoteCompletedEvent,
  QuoteCreateFailedEvent,
  PaymentIntentCreatedEvent,
  PaymentIntentCreateFailedEvent,
  PaymentCreateFailedEvent,
  PaymentCompletedEvent,
  PaymentCompleteFailedEvent,
  PaymentCreatedEvent,
  RemoteQuoteRequestedEvent,
  RemoteQuoteCalculatedEvent,
  RemoteQuoteCalculationFailedEvent,
  PaymentIntentCompletedEvent,
  PaymentIntentCompleteFailedEvent,
  PaymentCancelFailedEvent,
  PaymentCancelledEvent,
  RemotePaymentSendApprovedEvent,
  RemotePaymentPreparedEvent,
  PaymentFailedEvent,
  RemotePaymentSendConfirmedEvent,
  RemotePaymentSendRejectedEvent,
  InboundPaymentValidatedEvent,
  InboundPaymentValidationFailedEvent,
  InboundPaymentAcceptedEvent,
  InboundPaymentFailedEvent,
  InboundPaymentReserveFailedEvent,
  InboundPaymentAcceptFailedEvent,
  InboundPaymentFulfillFailedEvent,
  InboundPaymentFulfilledEvent,
  InboundPaymentFinalizedEvent,
  InboundPaymentStepFailedPayload,
  PaymentIntentCompletedPayload,
  PaymentIntentExpiredPayload,
  PaymentCompleteFailedAdditionalData,
  PaymentIntentExpiredEvent,
  PaymentExpiredEvent,
  InboundPaymentValidationFailedPayload,
  StreamTotals
} from 'payments-public-types-lib';

const fxKey = (
  peerId: string,
  direction: 'source' | 'destination',
  assetCode: string
) => `${peerId}:${direction}:${assetCode}`;

const intraFxKey = (sourceAssetCode: string, destinationAssetCode: string) =>
  `INTRA:${sourceAssetCode}:${destinationAssetCode}`;

export interface PaymentIntentAggregateOptions {
  // How long a remote payment has to send before it ends partly paid
  // (RZB-2). Defaults to DEFAULT_REMOTE_PAYMENT_SEND_TIMEOUT_MS.
  remotePaymentSendTimeoutMs?: number;
}

// Whether Payments' expiry ended the payment. PAL's release of the
// reservation moves an expired payment on to FAILED, and keeps the reason.
function hasExpired(payment: IRemoteSentPayment): boolean {
  return (
    payment.state === 'EXPIRED' ||
    (payment.state === 'FAILED' &&
      payment.failReason === PAYMENT_EXPIRED_REASON)
  );
}

export class PaymentIntentAggregate {
  private newPaymentIntentIds: string[] = [];
  private completedPaymentIntentIds: string[] = [];
  /** Payment intents with quotes array that changed this batch. */
  private updatedQuotePaymentIntentIds = new Set<string>();
  private newSentPaymentsMap = new Map<string, string[]>(); // paymentIntentId, paymentIds
  private completedLocalPayments = new Map<string, string[]>(); // paymentIntentId, paymentIds
  private approvedRemotePayments = new Map<string, string[]>(); // paymentIntentId, paymentIds
  private sendingRemotePayments = new Map<string, string[]>(); // paymentIntentId, paymentIds
  private confirmedRemotePayments = new Map<string, string[]>(); // paymentIntentId, paymentIds
  private rejectedRemotePayments = new Map<string, string[]>(); // paymentIntentId, paymentIds
  private completedRemotePayments = new Map<string, string[]>(); // paymentIntentId, paymentIds
  private failedRemotePayments = new Map<string, string[]>(); // paymentIntentId, paymentIds
  private expiredRemotePayments = new Map<string, string[]>(); // paymentIntentId, paymentIds
  private expiredPaymentIntentIds: string[] = [];
  private completingPaymentIntentIds = new Set<string>();
  // Expired with nothing received, then credited in this batch.
  private lateExpiryNotices = new Map<string, string>(); // paymentIntentId, requestId
  private cancelledPayments = new Map<string, string[]>(); // paymentIntentId, paymentIds
  private newInboundPayments = new Map<string, string[]>(); // paymentIntentId, inboundPaymentIds
  private acceptedInboundPayments = new Map<string, string[]>(); // paymentIntentId, inboundPaymentIds
  private failedInboundPayments = new Map<string, string[]>(); // paymentIntentId, inboundPaymentIds
  private fulfilledInboundPayments = new Map<string, string[]>(); // paymentIntentId, inboundPaymentIds
  private finalizedInboundPayments = new Map<string, string[]>(); // paymentIntentId, inboundPaymentIds
  private paymentIntentMap = new Map<string, IPaymentIntent>();
  private walletAddressMap = new Map<string, IWalletAddress>();
  private remotePaymentIntentFetchErrors = new Map<string, Error>();
  // The OP server mints a fresh connection token on every fetch, so the ILP
  // address and the shared secret are only valid as a pair. Cache them
  // together, never separately. Cleared per batch like every other map here.
  private remoteStreamCredentials = new Map<string, IRemoteStreamCredentials>();
  private peerMap = new Map<string, IPeer | null>(); // ilpAddress, peer
  private peerFetchErrors = new Map<string, Error>(); // ilpAddress, error
  private peersById = new Map<string, IPeer | null>(); // peerId, peer
  private peerByIdFetchErrors = new Map<string, Error>(); // peerId, error
  private fxRateMap = new Map<string, number | null>(); // fxKey, rate
  private fxRateFetchErrors = new Map<string, Error>(); // fxKey, error

  constructor(
    private _repo: IPaymentIntentRepository,
    private _palService: IPalService,
    private _remotePaymentIntentService: IRemotePaymentIntentService,
    private _logger: ILogger,
    private _options: PaymentIntentAggregateOptions = {}
  ) {}

  async handleBatch(batch: IMessage[]): Promise<{ events: IMessage[] }> {
    this._logger.debug(`handleBatch — ${batch.length} cmd(s)`);
    const cmds = this._orderExpiryLast(batch);
    const outputEvents: IMessage[] = [];
    this.lateExpiryNotices.clear();

    // prefetch any external data needed to process the batch
    const walletAddressIdSet = new Set<string>();
    const paymentIntentIdsSet = new Set<string>();
    const remoteUrlByProposedId = new Map<string, string>(); // proposed id -> url
    for (const cmd of cmds) {
      if (cmd.msgName === CreatePaymentIntentCmd.name) {
        const payload = (cmd as CreatePaymentIntentCmd).payload;
        walletAddressIdSet.add(payload.receiverWalletAddressId);
      } else if (
        cmd.msgName === CreateQuoteCmd.name ||
        cmd.msgName === CreatePaymentCmd.name
      ) {
        const payload = (cmd as CreateQuoteCmd | CreatePaymentCmd).payload;
        walletAddressIdSet.add(payload.senderWalletAddressId);
        if (payload.remotePaymentIntentUrl) {
          // imported from the remote below, not fetched locally
          remoteUrlByProposedId.set(
            payload.paymentIntentId,
            payload.remotePaymentIntentUrl
          );
          continue;
        }
      }
      if (cmd.msgKey) paymentIntentIdsSet.add(cmd.msgKey);
    }

    const uniqueRemoteUrls = [...new Set(remoteUrlByProposedId.values())];
    const [walletAddresses, existingPaymentIntents, existingByUrl] =
      await Promise.all([
        this._palService.getWalletAddresses([...walletAddressIdSet]),
        this._repo.fetchByIdsWithPayments([...paymentIntentIdsSet]),
        this._repo.fetchIdsByRemoteUrls(uniqueRemoteUrls)
      ]);

    for (const walletAddress of walletAddresses) {
      this.walletAddressMap.set(walletAddress.id, walletAddress);
    }

    for (const paymentIntent of existingPaymentIntents) {
      this.paymentIntentMap.set(paymentIntent.id, paymentIntent);
    }

    await this._importRemotePaymentIntents(
      remoteUrlByProposedId,
      existingByUrl
    );

    // second prefetch pass: peers + FX rates. Must come after all intent
    // prefetching (local read, remote import)

    // Resolve inbound peers by id first
    const peerIdsToFetch = new Set<string>();
    for (const cmd of cmds) {
      if (cmd.msgName === CalculateRemoteQuoteCmd.name) {
        peerIdsToFetch.add((cmd as CalculateRemoteQuoteCmd).payload.peerId);
      } else if (cmd.msgName === ValidateInboundPaymentCmd.name) {
        peerIdsToFetch.add((cmd as ValidateInboundPaymentCmd).payload.peerId);
      }
    }
    // TODO: batch fetch from PAL (eg getPeers)?)
    await Promise.all(
      Array.from(peerIdsToFetch, async (peerId) => {
        try {
          this.peersById.set(
            peerId,
            await this._palService.getPeerById(peerId)
          );
        } catch (err) {
          this.peerByIdFetchErrors.set(peerId, err as Error);
        }
      })
    );

    const ilpAddressesToFetch = new Set<string>();
    const fxToFetch = new Map<string, IFxRateRequest>();

    for (const cmd of cmds) {
      if (cmd.msgName === CreateQuoteCmd.name) {
        const quoteCmd = cmd as CreateQuoteCmd;
        this._collectIlpAddress(quoteCmd, ilpAddressesToFetch);
        this._collectIntraAseFxLookup(
          quoteCmd.payload.paymentIntentId,
          quoteCmd.payload.senderWalletAddressId,
          fxToFetch
        );
      } else if (cmd.msgName === CreatePaymentCmd.name) {
        const paymentCmd = cmd as CreatePaymentCmd;
        // Quoteless remote payments resolve the peer at creation (the quote
        // path binds it via addPendingRemoteQuote instead).
        this._collectIlpAddress(paymentCmd, ilpAddressesToFetch);
        this._collectIntraAseFxLookup(
          paymentCmd.payload.paymentIntentId,
          paymentCmd.payload.senderWalletAddressId,
          fxToFetch
        );
      } else if (cmd.msgName === CompleteRemoteQuoteCmd.name) {
        this._collectFxLookup(cmd as CompleteRemoteQuoteCmd, fxToFetch);
      } else if (cmd.msgName === CalculateRemoteQuoteCmd.name) {
        const payload = (cmd as CalculateRemoteQuoteCmd).payload;
        this._collectInboundFxLookup(
          payload,
          this.peersById.get(payload.peerId)?.assetCode,
          fxToFetch
        );
      } else if (cmd.msgName === ValidateInboundPaymentCmd.name) {
        // Peer asset (and thus the FX lookup) is resolved from PAL by peerId,
        // prefetched into peersById above — mirrors the CalculateRemoteQuoteCmd
        // case; the asset is not carried on the command.
        const payload = (cmd as ValidateInboundPaymentCmd).payload;
        this._collectInboundFxLookup(
          payload,
          this.peersById.get(payload.peerId)?.assetCode,
          fxToFetch
        );
      }
    }

    await Promise.all([
      ...Array.from(ilpAddressesToFetch, async (ilpAddress) => {
        try {
          // PAL chooses the peer with the longest whole-segment match: a
          // route prefix, or the peer's own address one segment above the
          // destination, <serverAddress>.<connectionToken> (RZB-5).
          const peer =
            await this._palService.getPeerForIlpDestination(ilpAddress);
          this.peerMap.set(ilpAddress, peer);
        } catch (err) {
          this.peerFetchErrors.set(ilpAddress, err as Error);
        }
      }),
      ...Array.from(fxToFetch.entries(), async ([key, request]) => {
        try {
          const rate = await this._palService.getRates(request);
          this.fxRateMap.set(key, rate ?? null);
        } catch (err) {
          this.fxRateFetchErrors.set(key, err as Error);
        }
      })
    ]);

    for (const cmd of cmds) {
      let event: IMessage | IMessage[];
      if (cmd.msgName === CreatePaymentIntentCmd.name) {
        event = this.handleCreatePaymentIntentCommand(
          cmd as CreatePaymentIntentCmd
        );
      } else if (cmd.msgName === CompletePaymentIntentCmd.name) {
        event = this.handleCompletePaymentIntentCommand(
          cmd as CompletePaymentIntentCmd
        );
      } else if (cmd.msgName === CreateQuoteCmd.name) {
        event = await this.handleCreateQuoteCommand(cmd as CreateQuoteCmd);
      } else if (cmd.msgName === CreatePaymentCmd.name) {
        event = await this.handleCreatePaymentCommand(cmd as CreatePaymentCmd);
      } else if (cmd.msgName === ApprovePaymentCmd.name) {
        event = await this.handleApprovePaymentCommand(
          cmd as ApprovePaymentCmd
        );
      } else if (cmd.msgName === CancelPaymentCmd.name) {
        event = await this.handleCancelPaymentCommand(cmd as CancelPaymentCmd);
      } else if (cmd.msgName === CompleteRemoteQuoteCmd.name) {
        event = await this.handleCompleteRemoteQuoteCommand(
          cmd as CompleteRemoteQuoteCmd
        );
      } else if (cmd.msgName === FailRemoteQuoteCmd.name) {
        event = this.handleFailRemoteQuoteCommand(cmd as FailRemoteQuoteCmd);
      } else if (cmd.msgName === CalculateRemoteQuoteCmd.name) {
        event = this.handleCalculateRemoteQuoteCommand(
          cmd as CalculateRemoteQuoteCmd
        );
      } else if (cmd.msgName === PrepareRemotePaymentCmd.name) {
        event = await this.handlePrepareRemotePaymentCommand(
          cmd as PrepareRemotePaymentCmd
        );
      } else if (cmd.msgName === FailRemotePaymentCmd.name) {
        event = this.handleFailRemotePaymentCommand(
          cmd as FailRemotePaymentCmd
        );
      } else if (cmd.msgName === ConfirmRemotePaymentCmd.name) {
        event = this.handleConfirmRemotePaymentCommand(
          cmd as ConfirmRemotePaymentCmd
        );
      } else if (cmd.msgName === RejectRemotePaymentCmd.name) {
        event = this.handleRejectRemotePaymentCommand(
          cmd as RejectRemotePaymentCmd
        );
      } else if (cmd.msgName === CompleteRemotePaymentCmd.name) {
        event = this.handleCompleteRemotePaymentCommand(
          cmd as CompleteRemotePaymentCmd
        );
      } else if (cmd.msgName === ValidateInboundPaymentCmd.name) {
        event = this.handleValidateInboundPaymentCommand(
          cmd as ValidateInboundPaymentCmd
        );
      } else if (cmd.msgName === AcceptInboundPaymentCmd.name) {
        event = this.handleAcceptInboundPaymentCommand(
          cmd as AcceptInboundPaymentCmd
        );
      } else if (cmd.msgName === FailInboundPaymentCmd.name) {
        event = this.handleFailInboundPaymentCommand(
          cmd as FailInboundPaymentCmd
        );
      } else if (cmd.msgName === MarkInboundPaymentFulfilledCmd.name) {
        event = this.handleMarkInboundPaymentFulfilledCommand(
          cmd as MarkInboundPaymentFulfilledCmd
        );
      } else if (cmd.msgName === FinalizeInboundPaymentCmd.name) {
        event = this.handleFinalizeInboundPaymentCommand(
          cmd as FinalizeInboundPaymentCmd
        );
      } else if (cmd.msgName === ExpirePaymentIntentCmd.name) {
        event = this.handleExpirePaymentIntentCommand(
          cmd as ExpirePaymentIntentCmd
        );
      } else if (cmd.msgName === FinishPaymentIntentCompletionCmd.name) {
        event = this.handleFinishPaymentIntentCompletionCommand(
          cmd as FinishPaymentIntentCompletionCmd
        );
      } else if (cmd.msgName === ExpireRemotePaymentCmd.name) {
        event = this.handleExpireRemotePaymentCommand(
          cmd as ExpireRemotePaymentCmd
        );
      } else {
        throw new Error('Unexpected command');
      }
      const events = Array.isArray(event) ? event : [event];
      outputEvents.push(...events);
    }

    // After every credit in the batch, so that one notice has them all.
    for (const [paymentIntentId, requestId] of this.lateExpiryNotices) {
      outputEvents.push(
        new PaymentIntentExpiredEvent(
          this._toExpiredPayload(
            this._getPaymentIntent(paymentIntentId).toObject()
          ),
          requestId
        )
      );
    }

    return { events: outputEvents };
  }

  /**
   * Moves the expiry check's commands after every other command in the batch,
   * and drops repeats. A confirm or reject for the same payment in this batch
   * then settles it first, and the expiry finds it no longer expirable. A credit
   * in this batch is counted before its intent stops waiting for it. The expiry
   * check can resend a command before the first is handled, hence the dedupe.
   */
  private _orderExpiryLast(cmds: IMessage[]): IMessage[] {
    const others: IMessage[] = [];
    const expiries = new Map<string, IMessage>();
    for (const cmd of cmds) {
      if (cmd.msgName === ExpirePaymentIntentCmd.name) {
        const { paymentIntentId } = (cmd as ExpirePaymentIntentCmd).payload;
        expiries.set(`intent:${paymentIntentId}`, cmd);
      } else if (cmd.msgName === FinishPaymentIntentCompletionCmd.name) {
        const { paymentIntentId } = (cmd as FinishPaymentIntentCompletionCmd)
          .payload;
        expiries.set(`completion:${paymentIntentId}`, cmd);
      } else if (cmd.msgName === ExpireRemotePaymentCmd.name) {
        const { paymentIntentId, paymentId } = (cmd as ExpireRemotePaymentCmd)
          .payload;
        expiries.set(`payment:${paymentIntentId}:${paymentId}`, cmd);
      } else {
        others.push(cmd);
      }
    }
    return [...others, ...expiries.values()];
  }

  private handleCreatePaymentIntentCommand(cmd: CreatePaymentIntentCmd) {
    this._logger.debug(
      `handleCreatePaymentIntentCommand — id: ${cmd.payload.id} walletAddressId: ${cmd.payload.receiverWalletAddressId}`
    );
    try {
      const {
        id,
        receiverWalletAddressId,
        receiverWalletAddress,
        expiresAt,
        incomingAmount,
        metadata
      } = cmd.payload;

      if (this.paymentIntentMap.has(id)) {
        throw new CannotCreateDuplicatePaymentIntentError(
          `Payment intent with id ${id} already exists`
        );
      }

      const walletAddress = this.walletAddressMap.get(receiverWalletAddressId);
      if (!walletAddress) {
        throw new WalletAddressNotFoundError(
          `Wallet address ${receiverWalletAddressId} not found`
        );
      }
      if (!walletAddress.isActive) {
        throw new WalletAddressInactiveError(
          `Wallet address ${receiverWalletAddressId} is not active`
        );
      }

      // NOTE: Should we validate asset match if incomingAmount provided?
      // Currently incomingAmount on the command is a bare number.
      // Keep and use wallet address asset? Or require as means of confirming
      // the sender understands the asset to be used?
      // - v1 Rafiki requires it to be passed in

      const destination = PaymentIntentDestination.LOCAL;

      const entity = PaymentIntent.create(
        id,
        receiverWalletAddressId,
        receiverWalletAddress,
        destination,
        walletAddress.assetCode,
        walletAddress.assetScale,
        expiresAt ?? null,
        incomingAmount != null ? BigInt(incomingAmount) : null,
        undefined,
        undefined,
        undefined,
        metadata ? JSON.parse(metadata) : undefined
      );

      const paymentIntent = entity.toObject() as ILocalPaymentIntent;
      this.paymentIntentMap.set(id, paymentIntent);
      this.newPaymentIntentIds.push(id);

      this._logger.debug(
        `handleCreatePaymentIntentCommand — created id: ${id}`
      );
      return new PaymentIntentCreatedEvent(
        {
          id: paymentIntent.id,
          createdAt: paymentIntent.createdAt,
          expiresAt: paymentIntent.expiresAt,
          incomingAmount:
            paymentIntent.incomingAmount != null
              ? String(paymentIntent.incomingAmount)
              : null,
          receivedAmount: String(paymentIntent.receivedAmount),
          state: paymentIntent.state,
          receiverWalletAddress: paymentIntent.receiverWalletAddress,
          receiverWalletAddressId: paymentIntent.receiverWalletAddressId,
          destination: paymentIntent.destination,
          assetCode: paymentIntent.assetCode,
          assetScale: paymentIntent.assetScale,
          metadata: paymentIntent.metadata
        },
        cmd.requestId
      );
    } catch (err) {
      this._logger.debug(
        `handleCreatePaymentIntentCommand — failed id: ${cmd.payload.id} error: ${(err as Error).message}`
      );
      const event = new PaymentIntentCreateFailedEvent(
        {
          paymentIntentId: cmd.payload.id,
          ...getErrorDetails(err)
        },
        cmd.requestId
      );

      return event;
    }
  }

  // Sends nothing while packets are still to be credited: the event that answers
  // the client follows once they are.
  private handleCompletePaymentIntentCommand(
    cmd: CompletePaymentIntentCmd
  ): IMessage[] {
    this._logger.debug(
      `handleCompletePaymentIntentCommand — paymentIntentId: ${cmd.payload.id}`
    );
    const { id: paymentIntentId } = cmd.payload;

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);
      paymentIntent.complete({ requestId: cmd.requestId });
      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());

      return this._recordCompletion(paymentIntent, cmd.requestId);
    } catch (err) {
      return [
        new PaymentIntentCompleteFailedEvent(
          {
            id: cmd.payload.id,
            ...getErrorDetails(err)
          },
          cmd.requestId
        )
      ];
    }
  }

  // Idempotent: no-op unless the intent has waited long enough to complete.
  private handleFinishPaymentIntentCompletionCommand(
    cmd: FinishPaymentIntentCompletionCmd
  ): IMessage[] {
    const { paymentIntentId } = cmd.payload;
    this._logger.debug(
      `handleFinishPaymentIntentCompletionCommand — paymentIntentId: ${paymentIntentId}`
    );

    const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
    if (!paymentIntentObj) {
      this._logger.warn(
        `Cannot complete payment intent ${paymentIntentId}: not found`
      );
      return [];
    }

    const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);
    if (!paymentIntent.isCompleting) {
      return [];
    }
    paymentIntent.finishCompletion();
    this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
    return this._recordCompletion(paymentIntent, cmd.requestId);
  }

  /**
   * Call after a command that can complete an intent that had not ended. Marks
   * what to store, and returns the completed event if the intent completed.
   */
  private _recordCompletion(
    paymentIntent: PaymentIntent,
    requestId?: string
  ): IMessage[] {
    if (paymentIntent.isCompleting) {
      this._logger.debug(
        `Payment intent ${paymentIntent.id} completes once credited: ${paymentIntent.uncreditedPaymentIds.join(', ')}`
      );
      this.completingPaymentIntentIds.add(paymentIntent.id);
      return [];
    }
    if (paymentIntent.state !== 'COMPLETED') {
      return [];
    }
    this._logUncredited(paymentIntent);
    this.completedPaymentIntentIds.push(paymentIntent.id);
    return [
      new PaymentIntentCompletedEvent(
        this._toCompletedPayload(paymentIntent.toObject()),
        paymentIntent.completionRequestId ?? requestId
      )
    ];
  }

  // The FSP is told one total, so money it leaves out has to be reconciled.
  private _logUncredited(paymentIntent: PaymentIntent): void {
    const ids = paymentIntent.uncreditedPaymentIds;
    if (ids.length > 0) {
      this._logger.error(
        `Payment intent ${paymentIntent.id} ended as ${paymentIntent.state} without the uncredited inbound payment(s) ${ids.join(', ')}`
      );
    }
  }

  private async handleCreateQuoteCommand(cmd: CreateQuoteCmd) {
    this._logger.debug(
      `handleCreateQuoteCommand — quoteId: ${cmd.payload.id} paymentIntentId: ${cmd.payload.paymentIntentId}`
    );
    try {
      const {
        id: quoteId,
        senderWalletAddressId,
        senderWalletAddress,
        receiveAmount,
        debitAmount,
        paymentIntentId,
        remotePaymentIntentUrl: remoteUrl,
        createdAt
      } = cmd.payload;

      const walletAddress = this.walletAddressMap.get(senderWalletAddressId);
      if (!walletAddress) {
        throw new WalletAddressNotFoundError(
          `Wallet address ${senderWalletAddressId} not found`
        );
      }
      if (!walletAddress.isActive) {
        throw new WalletAddressInactiveError(
          `Wallet address ${senderWalletAddressId} is not active`
        );
      }

      if (remoteUrl) {
        const fetchError =
          this.remotePaymentIntentFetchErrors.get(paymentIntentId);
        if (fetchError) throw fetchError;
      }

      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      // NOTE: Do we check here if the receiving wallet address is deactivated?
      // Or is payment intent deactivation something that we could handle on a "wallet deactivated" event,
      // where we just mark all of the payment intents as EXPIRED/COMPLETED?

      // paymentIntent.id is authoritative from here — may differ from
      // paymentIntentId (proposed from cmd) when deduped to an existing id
      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);

      this._logger.debug(
        `handleCreateQuoteCommand — destination: ${paymentIntent.destination} paymentIntentId: ${paymentIntentId}`
      );

      if (paymentIntent.destination === 'LOCAL') {
        const exchangeRate = this._getIntraAseRate(
          walletAddress.assetCode,
          paymentIntent.assetCode
        );

        const completedQuote = paymentIntent.addLocalQuote({
          id: quoteId,
          senderWalletAddress: {
            id: senderWalletAddressId,
            address: senderWalletAddress,
            assetScale: walletAddress.assetScale,
            assetCode: walletAddress.assetCode
          },
          debitAmount: debitAmount ? BigInt(debitAmount) : undefined,
          receiveAmount: receiveAmount ? BigInt(receiveAmount) : undefined,
          exchangeRate,
          createdAt: createdAt ? new Date(createdAt) : undefined
        });

        this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
        this.updatedQuotePaymentIntentIds.add(paymentIntent.id);

        this._logger.debug(
          `handleCreateQuoteCommand — LOCAL quote completed quoteId: ${quoteId}, paymentIntentId: ${paymentIntent.id}`
        );
        return new QuoteCompletedEvent(
          {
            id: quoteId,
            paymentIntentId: paymentIntent.id,
            senderWalletAddress: completedQuote.senderWalletAddress,
            senderWalletAddressId: completedQuote.senderWalletAddressId,
            expiresAt: completedQuote.expiresAt.toISOString(),
            createdAt: completedQuote.createdAt.toISOString(),
            debitAmount: String(completedQuote.debitAmount),
            receiveAmount: String(completedQuote.receiveAmount),
            exchangeRate: completedQuote.exchangeRate,
            receiveAssetCode: paymentIntent.assetCode,
            receiveAssetScale: paymentIntent.assetScale
          },
          cmd.requestId
        );
      }

      // REMOTE: resolve peer, create pending quote, emit event to initiate quoting
      const { destinationIlpAddress } = paymentIntent;
      if (!destinationIlpAddress) {
        throw new MissingDestinationIlpAddressError(
          `Payment intent ${paymentIntentId} is missing destinationIlpAddress`
        );
      }

      const peerFetchError = this.peerFetchErrors.get(destinationIlpAddress);
      if (peerFetchError) throw peerFetchError;

      const peer = this.peerMap.get(destinationIlpAddress);
      if (!peer) {
        throw new PeerNotFoundError(
          `No peer found for ILP address ${destinationIlpAddress}`
        );
      }

      // probe amount: 1 unit of peer asset (e.g. scale 2 -> 100 = 1.00)
      const sourceAmount = 10n ** BigInt(peer.assetScale);

      paymentIntent.addPendingRemoteQuote({
        id: quoteId,
        senderWalletAddress: {
          id: senderWalletAddressId,
          address: senderWalletAddress,
          assetCode: walletAddress.assetCode,
          assetScale: walletAddress.assetScale
        },
        peerId: peer.peerId,
        peerAssetCode: peer.assetCode,
        peerAssetScale: peer.assetScale,
        sourceAmount,
        debitAmount: debitAmount ? BigInt(debitAmount) : undefined,
        receiveAmount: receiveAmount ? BigInt(receiveAmount) : undefined,
        createdAt: createdAt ? new Date(createdAt) : undefined
      });

      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
      this.updatedQuotePaymentIntentIds.add(paymentIntent.id);

      this._logger.debug(
        `handleCreateQuoteCommand — REMOTE quote pending quoteId: ${quoteId} destinationIlpAddress: ${destinationIlpAddress} peerId: ${peer.peerId}`
      );

      // Peer routing above used the stored address, which is fine as every
      // token for this receiver shares the same routable prefix. The packet
      // itself must use the address these credentials were minted with.
      const streamCredentials = await this._resolveRemoteStreamCredentials(
        paymentIntent.id,
        paymentIntent.remoteUrl ?? remoteUrl
      );

      return new RemoteQuoteRequestedEvent(
        {
          paymentIntentId: paymentIntent.id,
          quoteId,
          requestId: cmd.requestId,
          senderWalletAddress,
          senderAssetCode: walletAddress.assetCode,
          senderAssetScale: walletAddress.assetScale,
          receiverWalletAddress: paymentIntent.receiverWalletAddress,
          receiverAssetCode: paymentIntent.assetCode,
          receiverAssetScale: paymentIntent.assetScale,
          peerId: peer.peerId,
          peerAssetCode: peer.assetCode,
          peerAssetScale: peer.assetScale,
          sourceAmount: sourceAmount.toString(),
          destinationIlpAddress: streamCredentials.destinationIlpAddress,
          sharedSecret: streamCredentials.sharedSecret
        },
        cmd.requestId
      );
    } catch (err) {
      this._logger.debug(
        `handleCreateQuoteCommand — failed paymentIntentId: ${cmd.payload.paymentIntentId} error: ${(err as Error).message}`
      );
      return new QuoteCreateFailedEvent(
        {
          paymentIntentId: cmd.payload.paymentIntentId,
          ...getErrorDetails(err)
        },
        cmd.requestId
      );
    }
  }

  /**
   * Creates a payment against a payment intent.
   *
   * With `quoteId`, amounts come from the completed quote.
   * Without quote:
   * - Local intents fall back to `debitAmount`, then to the intent's
   *   `incomingAmount`. The receive amount comes from the intra-ASE rate.
   * - Remote intents are fixed-send: `debitAmount` is required. The receive
   *    amount is unknown without a quote and stays `null`, and the peer is
   *    resolved here from the intent's destination ILP address (whereas the
   *    quote path binds it during quoting instead).
   */
  private async handleCreatePaymentCommand(cmd: CreatePaymentCmd) {
    this._logger.debug(
      `handleCreatePaymentCommand — paymentId: ${cmd.payload.id} paymentIntentId: ${cmd.payload.paymentIntentId} quoteId: ${cmd.payload.quoteId}`
    );
    const {
      id: paymentId,
      senderWalletAddressId,
      senderWalletAddress,
      paymentIntentId,
      quoteId,
      debitAmount,
      createdAt,
      remotePaymentIntentUrl: remoteUrl,
      grantId,
      metadata
    } = cmd.payload;

    try {
      const walletAddress = this.walletAddressMap.get(senderWalletAddressId);
      if (!walletAddress) {
        throw new WalletAddressNotFoundError(
          `Wallet address ${senderWalletAddressId} not found`
        );
      }
      if (!walletAddress.isActive) {
        throw new WalletAddressInactiveError(
          `Wallet address ${senderWalletAddressId} is not active`
        );
      }

      if (remoteUrl) {
        const fetchError =
          this.remotePaymentIntentFetchErrors.get(paymentIntentId);
        if (fetchError) throw fetchError;
      }

      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);

      let payment: ISentPayment;
      if (paymentIntent.destination === 'LOCAL') {
        const exchangeRate = this._getIntraAseRate(
          walletAddress.assetCode,
          paymentIntent.assetCode
        );

        payment = paymentIntent.addLocalPayment({
          id: paymentId,
          senderWalletAddress: {
            id: senderWalletAddressId,
            address: senderWalletAddress,
            assetScale: walletAddress.assetScale,
            assetCode: walletAddress.assetCode
          },
          exchangeRate,
          quoteId,
          debitAmount: debitAmount ? BigInt(debitAmount) : undefined,
          createdAt: createdAt ? new Date(createdAt) : undefined,
          grantId,
          metadata: metadata ? JSON.parse(metadata) : undefined
        });
      } else if (quoteId) {
        payment = paymentIntent.addRemotePaymentFromQuote({
          id: paymentId,
          quoteId,
          senderWalletAddress: {
            id: senderWalletAddressId,
            address: senderWalletAddress,
            assetScale: walletAddress.assetScale,
            assetCode: walletAddress.assetCode
          },
          createdAt: createdAt ? new Date(createdAt) : undefined,
          grantId,
          metadata: metadata ? JSON.parse(metadata) : undefined
        });
      } else {
        // Quoteless remote payment is fixed-send only. The intent was imported
        // via remoteUrl and the the peer is resolved here since we dont have
        // it from the quoting step. receiveAmount is unkonwn (null).
        if (!debitAmount) {
          throw new InvalidPaymentAmountError(
            `Remote payment ${paymentId} without a quoteId requires a debitAmount`
          );
        }

        const { destinationIlpAddress } = paymentIntent;
        if (!destinationIlpAddress) {
          throw new MissingDestinationIlpAddressError(
            `Payment intent ${paymentIntent.id} is missing destinationIlpAddress`
          );
        }

        const peerFetchError = this.peerFetchErrors.get(destinationIlpAddress);
        if (peerFetchError) throw peerFetchError;

        const peer = this.peerMap.get(destinationIlpAddress);
        if (!peer) {
          throw new PeerNotFoundError(
            `No peer found for ILP address ${destinationIlpAddress}`
          );
        }

        payment = paymentIntent.addRemotePayment({
          id: paymentId,
          senderWalletAddress: {
            id: senderWalletAddressId,
            address: senderWalletAddress,
            assetScale: walletAddress.assetScale,
            assetCode: walletAddress.assetCode
          },
          debitAmount: BigInt(debitAmount),
          peerId: peer.peerId,
          createdAt: createdAt ? new Date(createdAt) : undefined,
          grantId,
          metadata: metadata ? JSON.parse(metadata) : undefined
        });
      }

      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
      this._appendToMap(this.newSentPaymentsMap, paymentIntent.id, paymentId);

      this._logger.debug(
        `handleCreatePaymentCommand — created paymentId: ${paymentId}`
      );

      return new PaymentCreatedEvent(
        {
          id: payment.id,
          paymentIntentId: payment.paymentIntentId,
          quoteId: payment.quoteId,
          senderWalletAddressId: payment.senderWalletAddressId,
          senderWalletAddress: payment.senderWalletAddress,
          debitAmount: String(payment.debitAmount),
          receiveAmount:
            payment.receiveAmount === null
              ? null
              : String(payment.receiveAmount),
          sentAmount: String(payment.sentAmount),
          state: payment.state,
          createdAt: payment.createdAt,
          assetCode: payment.assetCode,
          assetScale: payment.assetScale,
          receiveAssetCode: paymentIntent.assetCode,
          receiveAssetScale: paymentIntent.assetScale,
          metadata: payment.metadata,
          paymentIntentRemoteUrl: paymentIntent.remoteUrl
        },
        cmd.requestId
      );
    } catch (err) {
      this._logger.debug(
        `handleCreatePaymentCommand — failed paymentIntentId: ${cmd.payload.paymentIntentId} error: ${(err as Error).message}`
      );

      if (
        err instanceof DuplicatePaymentIdError ||
        err instanceof InvalidPaymentAmountError
      ) {
        return new PaymentCreateFailedEvent(
          {
            paymentIntentId: cmd.payload.paymentIntentId,
            grantId: cmd.payload.grantId,
            createdAt: cmd.payload.createdAt ?? new Date().toISOString(),
            ...getErrorDetails(err)
          },
          cmd.requestId
        );
      }

      let debitAmountValue: number | undefined;
      let receiveAmountValue: number | undefined;
      if (debitAmount) {
        // Failed Payment without quote
        debitAmountValue = debitAmount;
      } else if (quoteId) {
        // Failed Payment with quote
        const paymentIntent = this.paymentIntentMap.get(
          cmd.payload.paymentIntentId
        );
        const quote =
          paymentIntent &&
          paymentIntent.quotes.find((quote) => quote.id === quoteId);
        if (quote?.state !== QuoteState.FAILED) {
          debitAmountValue = Number(quote?.debitAmount);
          receiveAmountValue = Number(quote?.receiveAmount);
        }
      }

      const event = new PaymentCreateFailedEvent(
        {
          paymentIntentId: cmd.payload.paymentIntentId,
          grantId: cmd.payload.grantId,
          debitAmountValue,
          receiveAmountValue,
          createdAt: cmd.payload.createdAt ?? new Date().toISOString(), // todo: generate new date at aggregate level if createdAt not provided & pass it into the entity creation method
          ...getErrorDetails(err)
        },
        cmd.requestId
      );

      return event;
    }
  }

  private _quoteCompletedEvent(
    paymentIntent: PaymentIntent,
    quote: ICompletedQuote,
    requestId: string
  ): QuoteCompletedEvent {
    return new QuoteCompletedEvent(
      {
        id: quote.id,
        paymentIntentId: paymentIntent.id,
        senderWalletAddress: quote.senderWalletAddress,
        senderWalletAddressId: quote.senderWalletAddressId,
        expiresAt: quote.expiresAt.toISOString(),
        createdAt: quote.createdAt.toISOString(),
        debitAmount: String(quote.debitAmount),
        receiveAmount: String(quote.receiveAmount),
        exchangeRate: quote.exchangeRate,
        receiveAssetCode: paymentIntent.assetCode,
        receiveAssetScale: paymentIntent.assetScale,
        paymentIntentRemoteUrl: paymentIntent.remoteUrl
      },
      requestId
    );
  }

  // ILP reports a quote's result again when its command is redelivered. A
  // remote quote that already ended answers as it first did: the first
  // answer may never have left, and a different one could reach the client
  // before it, since the two events aren't ordered. Only a failure's
  // errorType can differ: it isn't kept on the quote, so it comes from the
  // command that came again.
  private _settledQuoteEvent(
    paymentIntent: PaymentIntent,
    quote: IQuote | undefined,
    requestId: string,
    errorType: QuoteCreateFailedEvent['payload']['errorType'] = 'Internal'
  ): QuoteCompletedEvent | QuoteCreateFailedEvent | undefined {
    if (quote?.state === 'COMPLETED') {
      return this._quoteCompletedEvent(paymentIntent, quote, requestId);
    }
    if (quote?.state === 'FAILED') {
      return new QuoteCreateFailedEvent(
        {
          paymentIntentId: paymentIntent.id,
          errorName: quote.errorName,
          errorType,
          message: quote.message
        },
        requestId
      );
    }
    return undefined;
  }

  private async handleCompleteRemoteQuoteCommand(cmd: CompleteRemoteQuoteCmd) {
    this._logger.debug(
      `handleCompleteRemoteQuoteCommand — quoteId: ${cmd.payload.quoteId} paymentIntentId: ${cmd.payload.paymentIntentId}`
    );
    const { quoteId, paymentIntentId, receiveAmountValue, probeSourceAmount } =
      cmd.payload;

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);

      const pendingQuoteObj = paymentIntent.quotes.find(
        (q) => q.id === quoteId
      );
      const settled = this._settledQuoteEvent(
        paymentIntent,
        pendingQuoteObj,
        cmd.requestId
      );
      if (settled) return settled;
      if (!pendingQuoteObj || pendingQuoteObj.state !== 'PENDING') {
        throw new InvalidQuoteIdError(
          `Pending quote ${quoteId} not found for payment intent ${paymentIntentId}`
        );
      }
      const { route, debitAmount: requestedDebit } = pendingQuoteObj;

      if (!route) {
        this._logger.warn(
          `handleCompleteRemoteQuoteCommand — pending quote ${quoteId} (paymentIntent ${paymentIntentId}) has no route`
        );
        throw new InvalidQuoteStateError(
          `Pending quote ${quoteId} has no route; it cannot be completed as remote`
        );
      }
      const { peerId, peerAssetCode, senderAssetCode } = route;

      let fxRate: number | undefined;
      if (senderAssetCode !== peerAssetCode) {
        const direction: 'source' | 'destination' = requestedDebit
          ? 'source'
          : 'destination';
        const key = fxKey(peerId, direction, senderAssetCode);
        const fxFetchError = this.fxRateFetchErrors.get(key);
        if (fxFetchError) throw fxFetchError;

        const rate = this.fxRateMap.get(key) ?? null;
        if (rate == null) {
          throw new RatesError(
            `Could not get FX rate from PAL for peer ${peerId} ${direction} asset ${senderAssetCode}`
          );
        }
        fxRate = rate;
      }

      const completedQuote = paymentIntent.completeRemoteQuote({
        id: quoteId,
        receiveAmountValue: BigInt(receiveAmountValue),
        probeSourceAmount:
          probeSourceAmount !== undefined
            ? BigInt(probeSourceAmount)
            : undefined,
        fxRate
      });

      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
      this.updatedQuotePaymentIntentIds.add(paymentIntent.id);

      return this._quoteCompletedEvent(
        paymentIntent,
        completedQuote,
        cmd.requestId
      );
    } catch (err) {
      return new QuoteCreateFailedEvent(
        {
          paymentIntentId: cmd.payload.paymentIntentId,
          ...getErrorDetails(err)
        },
        cmd.requestId
      );
    }
  }

  private handleFailRemoteQuoteCommand(cmd: FailRemoteQuoteCmd) {
    this._logger.debug(
      `handleFailRemoteQuoteCommand — quoteId: ${cmd.payload.quoteId} paymentIntentId: ${cmd.payload.paymentIntentId} error: ${cmd.payload.message}`
    );
    const { quoteId, paymentIntentId, errorName, message } = cmd.payload;
    const errorType = cmd.payload.errorType ?? 'Internal';

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);

      const settled = this._settledQuoteEvent(
        paymentIntent,
        paymentIntent.quotes.find((q) => q.id === quoteId),
        cmd.requestId,
        errorType
      );
      if (settled) return settled;

      paymentIntent.failRemoteQuote({ id: quoteId, errorName, message });

      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
      this.updatedQuotePaymentIntentIds.add(paymentIntent.id);

      return new QuoteCreateFailedEvent(
        { paymentIntentId, errorName, errorType, message },
        cmd.requestId
      );
    } catch (err) {
      return new QuoteCreateFailedEvent(
        {
          paymentIntentId,
          ...getErrorDetails(err)
        },
        cmd.requestId
      );
    }
  }

  private handleCalculateRemoteQuoteCommand(cmd: CalculateRemoteQuoteCmd) {
    this._logger.debug(
      `handleCalculateRemoteQuoteCommand — paymentIntentId: ${cmd.payload.paymentIntentId} packetId: ${cmd.payload.packetId}`
    );
    const { packetId, peerId, paymentIntentId } = cmd.payload;

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);

      // Peer asset was prefetched from PAL by peerId (not carried on the command).
      const peerFetchError = this.peerByIdFetchErrors.get(peerId);
      if (peerFetchError) throw peerFetchError;
      const peer = this.peersById.get(peerId);
      if (!peer) {
        throw new PeerNotFoundError(`No peer found for peer id ${peerId}`);
      }
      const { assetCode: peerAssetCode, assetScale: peerAssetScale } = peer;

      let fxRate: number | undefined;
      if (peerAssetCode !== paymentIntent.assetCode) {
        const key = fxKey(peerId, 'source', peerAssetCode);
        const fxFetchError = this.fxRateFetchErrors.get(key);
        if (fxFetchError) throw fxFetchError;

        const rate = this.fxRateMap.get(key) ?? null;
        if (rate == null) {
          throw new RatesError(
            `Could not get FX rate from PAL for peer ${peerId} source asset ${peerAssetCode}`
          );
        }
        fxRate = rate;
      }

      const sourceAmount = BigInt(cmd.payload.sourceAmount);
      const receiveAmount = paymentIntent.convertPeerAmount({
        sourceAmount,
        peerAssetCode,
        peerAssetScale,
        fxRate
      });

      return new RemoteQuoteCalculatedEvent(
        {
          packetId,
          peerId,
          paymentIntentId,
          receiveAmount: String(receiveAmount),
          receiveAssetCode: paymentIntent.assetCode,
          receiveAssetScale: paymentIntent.assetScale,
          streamTotals: this._streamTotals(paymentIntent, cmd.payload.streamRef)
        },
        cmd.requestId
      );
    } catch (err) {
      this._logger.debug(
        `handleCalculateRemoteQuoteCommand — failed paymentIntentId: ${paymentIntentId} error: ${(err as Error).message}`
      );
      return new RemoteQuoteCalculationFailedEvent(
        {
          packetId,
          peerId,
          paymentIntentId,
          ...getErrorDetails(err)
        },
        cmd.requestId
      );
    }
  }

  private async handleApprovePaymentCommand(cmd: ApprovePaymentCmd) {
    this._logger.debug(
      `handleApprovePaymentCommand — paymentId: ${cmd.payload.id} paymentIntentId: ${cmd.payload.paymentIntentId}`
    );
    const { id: paymentId, paymentIntentId } = cmd.payload;
    let errorContext: PaymentCompleteFailedAdditionalData = {};

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);

      if (paymentIntent.destination === 'LOCAL') {
        const payment = paymentIntent.completeLocalPayment({ id: paymentId });
        errorContext = {
          sentAmount: payment.sentAmount.toString(),
          debitAmount: payment.debitAmount.toString(),
          receiveAmount: payment.receiveAmount?.toString(),
          walletAddressId: payment.senderWalletAddressId,
          assetCode: payment.assetCode,
          assetScale: payment.assetScale,
          createdAt: payment.createdAt.toISOString()
        };
        this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
        this._appendToMap(
          this.completedLocalPayments,
          paymentIntent.id,
          paymentId
        );

        const events: IMessage[] = [
          new PaymentCompletedEvent(
            {
              id: payment.id,
              paymentIntentId: payment.paymentIntentId,
              senderWalletAddressId: payment.senderWalletAddressId,
              senderWalletAddress: payment.senderWalletAddress,
              debitAmount: String(payment.debitAmount),
              receiveAmount:
                payment.receiveAmount === null
                  ? null
                  : String(payment.receiveAmount),
              sentAmount: String(payment.sentAmount),
              state: payment.state,
              createdAt: payment.createdAt,
              assetCode: payment.assetCode,
              assetScale: payment.assetScale,
              receiveAssetCode: paymentIntent.assetCode,
              receiveAssetScale: paymentIntent.assetScale,
              grantId: payment.grantId,
              metadata: payment.metadata
            },
            cmd.requestId
          )
        ];
        events.push(...this._recordCompletion(paymentIntent, cmd.requestId));
        return events;
      }

      // REMOTE: transition to PROCESSING and emit approval event for PAL.
      if (!paymentIntent.destinationIlpAddress) {
        throw new MissingDestinationIlpAddressError(
          `Payment intent ${paymentIntentId} is missing destinationIlpAddress`
        );
      }

      const payment = paymentIntent.approveRemotePaymentSend({
        id: paymentId
      });
      errorContext = {
        sentAmount: payment.sentAmount.toString(),
        debitAmount: payment.debitAmount.toString(),
        receiveAmount: payment.receiveAmount?.toString(),
        walletAddressId: payment.senderWalletAddressId,
        assetCode: payment.assetCode,
        assetScale: payment.assetScale,
        createdAt: payment.createdAt.toISOString()
      };
      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
      this._appendToMap(
        this.approvedRemotePayments,
        paymentIntent.id,
        paymentId
      );

      return new RemotePaymentSendApprovedEvent(
        {
          paymentIntentId: paymentIntent.id,
          paymentId: payment.id,
          state: payment.state,
          senderWalletAddress: payment.senderWalletAddress,
          senderWalletAddressId: payment.senderWalletAddressId,
          destinationIlpAddress: paymentIntent.destinationIlpAddress,
          peerId: payment.peerId,
          requestId: cmd.requestId,
          debitAmount: String(payment.debitAmount),
          assetCode: payment.assetCode,
          assetScale: payment.assetScale
        },
        cmd.requestId
      );
    } catch (err) {
      const storedPayment = this.paymentIntentMap
        .get(cmd.payload.paymentIntentId)
        ?.sentPayments.find((p) => p.id === cmd.payload.id);

      return new PaymentCompleteFailedEvent(
        {
          id: cmd.payload.id,
          paymentIntentId: cmd.payload.paymentIntentId,
          grantId: this._grantIdForPayment(
            cmd.payload.paymentIntentId,
            cmd.payload.id
          ),
          ...(storedPayment && {
            debitAmount: String(storedPayment.debitAmount),
            receiveAmount:
              storedPayment.receiveAmount != null
                ? String(storedPayment.receiveAmount)
                : undefined,
            createdAt: storedPayment.createdAt.toISOString()
          }),
          ...errorContext,
          ...getErrorDetails(err)
        },
        cmd.requestId
      );
    }
  }

  private async handlePrepareRemotePaymentCommand(
    cmd: PrepareRemotePaymentCmd
  ) {
    this._logger.debug(
      `handlePrepareRemotePaymentCommand — paymentId: ${cmd.payload.paymentId} paymentIntentId: ${cmd.payload.paymentIntentId}`
    );
    const { paymentIntentId, paymentId, ledgerTransferId } = cmd.payload;
    let errorContext: PaymentCompleteFailedAdditionalData = {};

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);

      if (!paymentIntent.destinationIlpAddress) {
        throw new MissingDestinationIlpAddressError(
          `Payment intent ${paymentIntentId} is missing destinationIlpAddress`
        );
      }

      if (!paymentIntent.remoteUrl) {
        throw new Error(
          `Payment intent ${paymentIntentId} is missing remoteUrl; cannot fetch sharedSecret`
        );
      }

      // Fresh sharedSecret per prepare — the OP server regenerates on each
      // fetch, and we deliberately don't persist it on the intent nor prefetch
      // to ensure its not stale.
      const remoteDetails =
        await this._remotePaymentIntentService.fetchPaymentIntent(
          paymentIntent.remoteUrl
        );

      const { payment, sendDeadline } = paymentIntent.prepareRemotePayment({
        id: paymentId,
        ledgerTransferId,
        sendTimeoutMs: this._options.remotePaymentSendTimeoutMs
      });
      errorContext = {
        sentAmount: payment.sentAmount.toString(),
        walletAddressId: payment.senderWalletAddressId,
        assetCode: payment.assetCode,
        assetScale: payment.assetScale
      };
      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
      this._appendToMap(
        this.sendingRemotePayments,
        paymentIntent.id,
        paymentId
      );

      return new RemotePaymentPreparedEvent(
        {
          paymentIntentId: paymentIntent.id,
          paymentId: payment.id,
          ledgerTransferId,
          destinationIlpAddress: remoteDetails.destinationIlpAddress,
          peerId: payment.peerId,
          requestId: cmd.requestId,
          debitAmount: String(payment.debitAmount),
          receiveAmount:
            payment.receiveAmount === null
              ? null
              : String(payment.receiveAmount),
          assetCode: payment.assetCode,
          assetScale: payment.assetScale,
          sharedSecret: remoteDetails.sharedSecret,
          // The send's deadline (RZB-2). Each packet expires well before it.
          // The payment itself expires a grace period later, so a fulfill
          // that arrives in time reaches Payments first.
          expiresAt: sendDeadline.toISOString()
        },
        cmd.requestId
      );
    } catch (err) {
      return new PaymentCompleteFailedEvent(
        {
          id: cmd.payload.paymentId,
          paymentIntentId,
          grantId: this._grantIdForPayment(
            paymentIntentId,
            cmd.payload.paymentId
          ),
          ...errorContext,
          ...getErrorDetails(err)
        },
        cmd.requestId
      );
    }
  }

  private handleFailRemotePaymentCommand(cmd: FailRemotePaymentCmd) {
    this._logger.debug(
      `handleFailRemotePaymentCommand — paymentId: ${cmd.payload.paymentId} paymentIntentId: ${cmd.payload.paymentIntentId} reason: ${cmd.payload.reason}`
    );
    const { paymentIntentId, paymentId, reason } = cmd.payload;
    let errorContext: PaymentCompleteFailedAdditionalData = {};

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);
      if (
        paymentIntent.remoteSentPayments.find((p) => p.id === paymentId)
          ?.state === 'FAILED'
      ) {
        // The ledger repeats its answer when a command comes again (RHY-293).
        this._logger.debug(`Ignoring repeated failure of payment ${paymentId}`);
        return [];
      }
      const payment = paymentIntent.failRemotePayment({
        id: paymentId,
        reason
      });
      errorContext = {
        sentAmount: payment.sentAmount.toString(),
        walletAddressId: payment.senderWalletAddressId,
        assetCode: payment.assetCode,
        assetScale: payment.assetScale
      };
      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
      this._appendToMap(this.failedRemotePayments, paymentIntent.id, paymentId);

      return new PaymentFailedEvent(
        {
          id: payment.id,
          paymentIntentId: payment.paymentIntentId,
          senderWalletAddress: payment.senderWalletAddress,
          senderWalletAddressId: payment.senderWalletAddressId,
          debitAmount: String(payment.debitAmount),
          receiveAmount:
            payment.receiveAmount === null
              ? null
              : String(payment.receiveAmount),
          sentAmount: String(payment.sentAmount),
          state: payment.state,
          createdAt: payment.createdAt.toISOString(),
          assetCode: payment.assetCode,
          assetScale: payment.assetScale,
          receiveAssetCode: paymentIntent.assetCode,
          receiveAssetScale: paymentIntent.assetScale,
          reason: reason ?? payment.failReason,
          grantId: payment.grantId
        },
        cmd.requestId
      );
    } catch (err) {
      return new PaymentCompleteFailedEvent(
        {
          id: cmd.payload.paymentId,
          paymentIntentId,
          grantId: this._grantIdForPayment(
            paymentIntentId,
            cmd.payload.paymentId
          ),
          ...errorContext,
          ...getErrorDetails(err)
        },
        cmd.requestId
      );
    }
  }

  private handleConfirmRemotePaymentCommand(cmd: ConfirmRemotePaymentCmd) {
    this._logger.debug(
      `handleConfirmRemotePaymentCommand — paymentId: ${cmd.payload.paymentId} paymentIntentId: ${cmd.payload.paymentIntentId}`
    );
    const { paymentIntentId, paymentId } = cmd.payload;
    let errorContext: PaymentCompleteFailedAdditionalData = {};

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);
      const existingPayment = paymentIntent.remoteSentPayments.find(
        (p) => p.id === paymentId
      );
      if (!existingPayment) {
        throw new PaymentNotFoundError(
          `Payment ${paymentId} not found for ${paymentIntentId} payment intent`
        );
      }
      if (hasExpired(existingPayment)) {
        // TODO: Needs reconciliaiton or redesign that avoids this case.
        //
        // The fulfill reached Payments after the expiry check. The payment's
        // reservation may already be released, so the sender was not debited
        // for money the peer delivered. Nothing reconciles this yet.
        //
        // Potential redesign: Let ILP decide
        // - Payments sees payment should be exired, leaves as SENDIGN, fires event to ILp
        // - ILP: if packet pending, emite failure and tell payments to expire.
        //        if fulfulled (the gap case we are redesigning for), tell payments to complete.
        //        if packet not found, tell payments to expire.
        this._logger.error(
          {
            paymentIntentId,
            paymentId,
            ledgerTransferId: existingPayment.ledgerTransferId,
            peerId: existingPayment.peerId,
            debitAmount: String(existingPayment.debitAmount),
            assetCode: existingPayment.assetCode,
            assetScale: existingPayment.assetScale,
            expiresAt: existingPayment.expiresAt?.toISOString()
          },
          `Payment ${paymentId} was fulfilled after it expired; needs reconciliation`
        );
        return [];
      }
      if (existingPayment.state === 'COMPLETED') {
        // ILP repeats a confirmation when its Fulfill is redelivered. The
        // sender is already debited, so there is nothing left to do.
        this._logger.debug(
          `Ignoring repeated confirmation of completed payment ${paymentId}`
        );
        return [];
      }
      errorContext = {
        sentAmount: existingPayment.sentAmount.toString(),
        walletAddressId: existingPayment.senderWalletAddressId,
        assetCode: existingPayment.assetCode,
        assetScale: existingPayment.assetScale
      };
      if (!existingPayment.ledgerTransferId) {
        throw new Error(
          `Payment ${paymentId} is missing ledgerTransferId at confirm time`
        );
      }
      if (!paymentIntent.destinationIlpAddress) {
        throw new MissingDestinationIlpAddressError(
          `Payment intent ${paymentIntentId} is missing destinationIlpAddress`
        );
      }

      // A payment is stored as CONFIRMED before this event is sent, so a
      // repeated confirmation sends it again in case it never left. The
      // ledger commits a transfer once, so a repeat debits nothing more.
      let payment: IRemoteSentPayment = existingPayment;
      if (existingPayment.state !== 'CONFIRMED') {
        payment = paymentIntent.confirmRemotePayment({ id: paymentId });
        this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
        this._appendToMap(
          this.confirmedRemotePayments,
          paymentIntent.id,
          paymentId
        );
      }

      return new RemotePaymentSendConfirmedEvent(
        {
          paymentIntentId: paymentIntent.id,
          paymentId: payment.id,
          ledgerTransferId: existingPayment.ledgerTransferId,
          destinationIlpAddress: paymentIntent.destinationIlpAddress,
          peerId: payment.peerId,
          requestId: cmd.requestId,
          debitAmount: String(payment.debitAmount),
          assetCode: payment.assetCode,
          assetScale: payment.assetScale
        },
        cmd.requestId
      );
    } catch (err) {
      return new PaymentCompleteFailedEvent(
        {
          id: cmd.payload.paymentId,
          paymentIntentId,
          grantId: this._grantIdForPayment(
            paymentIntentId,
            cmd.payload.paymentId
          ),
          ...errorContext,
          ...getErrorDetails(err)
        },
        cmd.requestId
      );
    }
  }

  private handleRejectRemotePaymentCommand(cmd: RejectRemotePaymentCmd) {
    this._logger.debug(
      `handleRejectRemotePaymentCommand — paymentId: ${cmd.payload.paymentId} paymentIntentId: ${cmd.payload.paymentIntentId} reason: ${cmd.payload.reason} rejectCode: ${cmd.payload.rejectCode}`
    );
    const {
      paymentIntentId,
      paymentId,
      reason,
      rejectCode,
      rejectMessage,
      sentAmount
    } = cmd.payload;
    let errorContext: PaymentCompleteFailedAdditionalData = {};

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);
      const existingPayment = paymentIntent.remoteSentPayments.find(
        (p) => p.id === paymentId
      );
      if (!existingPayment) {
        throw new PaymentNotFoundError(
          `Payment ${paymentId} not found for ${paymentIntentId} payment intent`
        );
      }
      if (hasExpired(existingPayment)) {
        // Expiry is final, so ILP's late failure changes nothing. Nothing
        // releases the reservation yet: it stays held in full until RHY-176
        // has PAL void it, which then fails the payment. A failure that sent
        // part of the payment (RZB-2) means the peer was paid money the
        // sender won't be debited for. Like a late fulfill, it is logged for
        // reconciliation (RHY-296).
        if (sentAmount !== undefined && BigInt(sentAmount) > 0n) {
          this._logger.error(
            {
              paymentIntentId,
              paymentId,
              ledgerTransferId: existingPayment.ledgerTransferId,
              peerId: existingPayment.peerId,
              debitAmount: String(existingPayment.debitAmount),
              sentAmount,
              assetCode: existingPayment.assetCode,
              assetScale: existingPayment.assetScale,
              reason,
              rejectCode,
              expiresAt: existingPayment.expiresAt?.toISOString()
            },
            `Payment ${paymentId} sent ${sentAmount} before ILP reported it failed after it expired; needs reconciliation`
          );
          return [];
        }
        this._logger.debug(
          `Ignoring ILP failure for already expired payment ${paymentId}`
        );
        return [];
      }
      if (existingPayment.state === 'FAILED') {
        // ILP repeats a failure when its command is redelivered. The
        // reservation is already released, so there is nothing left to do.
        this._logger.debug(
          `Ignoring repeated failure of failed payment ${paymentId}`
        );
        return [];
      }
      errorContext = {
        sentAmount: existingPayment.sentAmount.toString(),
        walletAddressId: existingPayment.senderWalletAddressId,
        assetCode: existingPayment.assetCode,
        assetScale: existingPayment.assetScale
      };
      if (!existingPayment.ledgerTransferId) {
        throw new Error(
          `Payment ${paymentId} is missing ledgerTransferId at reject time`
        );
      }
      if (!paymentIntent.destinationIlpAddress) {
        throw new MissingDestinationIlpAddressError(
          `Payment intent ${paymentIntentId} is missing destinationIlpAddress`
        );
      }

      // A payment is stored as REJECTED before this event is sent, so a
      // repeated failure sends it again in case it never left. The ledger
      // releases a transfer once, so a repeat moves nothing more.
      let payment: IRemoteSentPayment = existingPayment;
      if (existingPayment.state !== 'REJECTED') {
        payment = paymentIntent.rejectRemotePayment({
          id: paymentId,
          reason,
          sentAmount: sentAmount !== undefined ? BigInt(sentAmount) : undefined
        });
        this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
        this._appendToMap(
          this.rejectedRemotePayments,
          paymentIntent.id,
          paymentId
        );
      }

      return new RemotePaymentSendRejectedEvent(
        {
          paymentIntentId: paymentIntent.id,
          paymentId: payment.id,
          ledgerTransferId: existingPayment.ledgerTransferId,
          reason,
          rejectCode,
          rejectMessage,
          destinationIlpAddress: paymentIntent.destinationIlpAddress,
          peerId: payment.peerId,
          requestId: cmd.requestId,
          debitAmount: String(payment.debitAmount),
          sentAmount: String(payment.sentAmount),
          assetCode: payment.assetCode,
          assetScale: payment.assetScale
        },
        cmd.requestId
      );
    } catch (err) {
      return new PaymentCompleteFailedEvent(
        {
          id: cmd.payload.paymentId,
          paymentIntentId,
          grantId: this._grantIdForPayment(
            paymentIntentId,
            cmd.payload.paymentId
          ),
          ...errorContext,
          ...getErrorDetails(err)
        },
        cmd.requestId
      );
    }
  }

  private handleCompleteRemotePaymentCommand(cmd: CompleteRemotePaymentCmd) {
    this._logger.debug(
      `handleCompleteRemotePaymentCommand — paymentId: ${cmd.payload.paymentId} paymentIntentId: ${cmd.payload.paymentIntentId}`
    );
    const { paymentIntentId, paymentId } = cmd.payload;
    let errorContext: PaymentCompleteFailedAdditionalData = {};

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);
      if (
        paymentIntent.remoteSentPayments.find((p) => p.id === paymentId)
          ?.state === 'COMPLETED'
      ) {
        // The ledger repeats its answer when a command comes again (RHY-293).
        this._logger.debug(
          `Ignoring repeated completion of payment ${paymentId}`
        );
        return [];
      }
      const payment = paymentIntent.completeRemotePayment({ id: paymentId });
      errorContext = {
        sentAmount: payment.sentAmount.toString(),
        walletAddressId: payment.senderWalletAddressId,
        assetCode: payment.assetCode,
        assetScale: payment.assetScale
      };
      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
      this._appendToMap(
        this.completedRemotePayments,
        paymentIntent.id,
        paymentId
      );

      const events: IMessage[] = [
        new PaymentCompletedEvent(
          {
            id: payment.id,
            paymentIntentId: payment.paymentIntentId,
            senderWalletAddressId: payment.senderWalletAddressId,
            senderWalletAddress: payment.senderWalletAddress,
            debitAmount: String(payment.debitAmount),
            receiveAmount:
              payment.receiveAmount === null
                ? null
                : String(payment.receiveAmount),
            sentAmount: String(payment.sentAmount),
            state: payment.state,
            createdAt: payment.createdAt,
            assetCode: payment.assetCode,
            assetScale: payment.assetScale,
            receiveAssetCode: paymentIntent.assetCode,
            receiveAssetScale: paymentIntent.assetScale,
            grantId: payment.grantId,
            metadata: payment.metadata
          },
          cmd.requestId
        )
      ];
      if (paymentIntent.state === 'COMPLETED') {
        events.push(
          new PaymentIntentCompletedEvent(
            this._toCompletedPayload(paymentIntent.toObject()),
            cmd.requestId
          )
        );
      }
      return events;
    } catch (err) {
      return new PaymentCompleteFailedEvent(
        {
          id: cmd.payload.paymentId,
          paymentIntentId,
          grantId: this._grantIdForPayment(
            paymentIntentId,
            cmd.payload.paymentId
          ),
          ...errorContext,
          ...getErrorDetails(err)
        },
        cmd.requestId
      );
    }
  }

  private handleValidateInboundPaymentCommand(cmd: ValidateInboundPaymentCmd) {
    this._logger.debug(
      `handleValidateInboundPaymentCommand — inboundPaymentId: ${cmd.payload.id} paymentIntentId: ${cmd.payload.paymentIntentId} packetId: ${cmd.payload.packetId}`
    );
    const {
      id: inboundPaymentId,
      paymentIntentId,
      packetId,
      peerId,
      ledgerTransferId
    } = cmd.payload;

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);

      const alreadyValidated = paymentIntent.findValidatedInboundPayment({
        id: inboundPaymentId,
        packetId,
        peerId
      });
      if (alreadyValidated) {
        return this._toInboundPaymentValidatedEvent(
          paymentIntent,
          alreadyValidated,
          cmd.requestId
        );
      }

      // Peer asset is resolved from PAL by peerId (prefetched into peersById),
      // not carried on the inbound ILP event.
      const peerByIdError = this.peerByIdFetchErrors.get(peerId);
      if (peerByIdError) throw peerByIdError;
      const peer = this.peersById.get(peerId);
      if (!peer) {
        throw new PeerNotFoundError(`No peer found for peer id ${peerId}`);
      }
      const { assetCode: peerAssetCode, assetScale: peerAssetScale } = peer;

      let fxRate: number | undefined;
      if (peerAssetCode !== paymentIntent.assetCode) {
        const key = fxKey(peerId, 'source', peerAssetCode);
        const fxFetchError = this.fxRateFetchErrors.get(key);
        if (fxFetchError) throw fxFetchError;

        const rate = this.fxRateMap.get(key) ?? null;
        if (rate == null) {
          throw new RatesError(
            `Could not get FX rate from PAL for peer ${peerId} source asset ${peerAssetCode}`
          );
        }
        fxRate = rate;
      }

      const inboundPayment = paymentIntent.addInboundPayment({
        id: inboundPaymentId,
        packetId,
        peerId,
        peerAssetCode,
        peerAssetScale,
        sourceAmount: BigInt(cmd.payload.sourceAmount),
        fxRate,
        expiresAt: cmd.payload.expiresAt
          ? new Date(cmd.payload.expiresAt)
          : undefined,
        streamRef: cmd.payload.streamRef,
        ledgerTransferId
      });

      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
      this._appendToMap(
        this.newInboundPayments,
        paymentIntent.id,
        inboundPaymentId
      );

      return this._toInboundPaymentValidatedEvent(
        paymentIntent,
        inboundPayment,
        cmd.requestId
      );
    } catch (err) {
      this._logger.debug(
        `handleValidateInboundPaymentCommand — failed paymentIntentId: ${paymentIntentId} error: ${(err as Error).message}`
      );
      return new InboundPaymentValidationFailedEvent(
        {
          paymentIntentId,
          inboundPaymentId,
          packetId,
          peerId,
          overIncomingAmount: this._overIncomingAmount(cmd, err),
          ...getErrorDetails(err)
        },
        cmd.requestId
      );
    }
  }

  private _toInboundPaymentValidatedEvent(
    paymentIntent: PaymentIntent,
    inboundPayment: IInboundPayment,
    requestId: string
  ): InboundPaymentValidatedEvent {
    return new InboundPaymentValidatedEvent(
      {
        paymentIntentId: paymentIntent.id,
        inboundPaymentId: inboundPayment.id,
        packetId: inboundPayment.packetId,
        peerId: inboundPayment.peerId,
        requestId,
        ledgerTransferId: inboundPayment.ledgerTransferId,
        sourceAmount: String(inboundPayment.sourceAmount),
        peerAssetCode: inboundPayment.peerAssetCode,
        peerAssetScale: inboundPayment.peerAssetScale,
        receiveAmount: String(inboundPayment.receiveAmount),
        receiveAssetCode: paymentIntent.assetCode,
        receiveAssetScale: paymentIntent.assetScale,
        receiverWalletAddressId: paymentIntent.receiverWalletAddressId,
        state: inboundPayment.state,
        createdAt: inboundPayment.createdAt
      },
      requestId
    );
  }

  private _overIncomingAmount(
    cmd: ValidateInboundPaymentCmd,
    err: unknown
  ): InboundPaymentValidationFailedPayload['overIncomingAmount'] {
    const { paymentIntentId, streamRef } = cmd.payload;
    const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
    if (!(err instanceof IncomingAmountExceededError) || !paymentIntentObj) {
      return undefined;
    }
    const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);
    return {
      receiveAmount: String(err.receiveAmount),
      receiveAssetCode: paymentIntent.assetCode,
      receiveAssetScale: paymentIntent.assetScale,
      streamTotals: this._streamTotals(paymentIntent, streamRef)
    };
  }

  private _streamTotals(
    paymentIntent: PaymentIntent,
    streamRef: string | undefined
  ): StreamTotals | undefined {
    if (streamRef === undefined) {
      return undefined;
    }
    const { totalReceived, receiveMax } = paymentIntent.streamTotals(streamRef);
    return {
      totalReceived: String(totalReceived),
      ...(receiveMax !== undefined && { receiveMax: String(receiveMax) })
    };
  }

  // The state is stored before its event is sent, so a command whose event was
  // lost comes again. The validate, accept, fail and mark-fulfilled handlers
  // then change nothing, and repeat the event of the state the payment is in.
  private handleAcceptInboundPaymentCommand(
    cmd: AcceptInboundPaymentCmd
  ): IMessage[] {
    const { inboundPaymentId, paymentIntentId } = cmd.payload;
    this._logger.debug(
      `handleAcceptInboundPaymentCommand — inboundPaymentId: ${inboundPaymentId} paymentIntentId: ${paymentIntentId}`
    );

    try {
      const paymentIntent = this._getPaymentIntent(paymentIntentId);
      const { outcome, inboundPayment } = paymentIntent.acceptInboundPayment({
        id: inboundPaymentId
      });
      if (outcome !== 'UNCHANGED') {
        this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
        this._appendToMap(
          outcome === 'FAILED'
            ? this.failedInboundPayments
            : this.acceptedInboundPayments,
          paymentIntent.id,
          inboundPaymentId
        );
      }

      if (inboundPayment.state === 'FAILED') {
        return [
          new InboundPaymentAcceptFailedEvent(
            this._toStepFailedPayload(
              paymentIntent,
              inboundPayment,
              cmd.requestId
            ),
            cmd.requestId
          )
        ];
      }

      if (inboundPayment.state !== 'ACCEPTED') {
        this._logger.debug(
          `Inbound payment ${inboundPaymentId} already ${inboundPayment.state}`
        );
        return [];
      }
      return [
        new InboundPaymentAcceptedEvent(
          {
            paymentIntentId: paymentIntent.id,
            inboundPaymentId: inboundPayment.id,
            packetId: inboundPayment.packetId,
            peerId: inboundPayment.peerId,
            requestId: cmd.requestId,
            ledgerTransferId: inboundPayment.ledgerTransferId,
            receiveAmount: String(inboundPayment.receiveAmount),
            receiveAssetCode: paymentIntent.assetCode,
            receiveAssetScale: paymentIntent.assetScale,
            streamTotals: this._streamTotals(
              paymentIntent,
              inboundPayment.streamRef
            ),
            state: inboundPayment.state
          },
          cmd.requestId
        )
      ];
    } catch (err) {
      return [this._toInboundPaymentFailedEvent(cmd, err)];
    }
  }

  private handleFailInboundPaymentCommand(
    cmd: FailInboundPaymentCmd
  ): IMessage[] {
    const { inboundPaymentId, paymentIntentId, failedStep, reason } =
      cmd.payload;
    this._logger.debug(
      `handleFailInboundPaymentCommand — inboundPaymentId: ${inboundPaymentId} paymentIntentId: ${paymentIntentId} failedStep: ${failedStep} reason: ${reason}`
    );

    try {
      const paymentIntent = this._getPaymentIntent(paymentIntentId);
      const wasCompleting = paymentIntent.isCompleting;
      const { failed, inboundPayment } = paymentIntent.failInboundPayment({
        id: inboundPaymentId,
        reason
      });
      if (failed) {
        this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
        this._appendToMap(
          this.failedInboundPayments,
          paymentIntent.id,
          inboundPaymentId
        );
      }

      const payload = this._toStepFailedPayload(
        paymentIntent,
        inboundPayment,
        cmd.requestId
      );
      return [
        failedStep === 'RESERVE'
          ? new InboundPaymentReserveFailedEvent(payload, cmd.requestId)
          : new InboundPaymentFulfillFailedEvent(payload, cmd.requestId),
        ...(failed && wasCompleting
          ? this._recordCompletion(paymentIntent, cmd.requestId)
          : [])
      ];
    } catch (err) {
      return [this._toInboundPaymentFailedEvent(cmd, err)];
    }
  }

  private handleMarkInboundPaymentFulfilledCommand(
    cmd: MarkInboundPaymentFulfilledCmd
  ): IMessage[] {
    const { inboundPaymentId, paymentIntentId } = cmd.payload;
    this._logger.debug(
      `handleMarkInboundPaymentFulfilledCommand — inboundPaymentId: ${inboundPaymentId} paymentIntentId: ${paymentIntentId}`
    );

    try {
      const paymentIntent = this._getPaymentIntent(paymentIntentId);
      const { fulfilled, inboundPayment } =
        paymentIntent.markInboundPaymentFulfilled({ id: inboundPaymentId });
      if (fulfilled) {
        this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
        this._appendToMap(
          this.fulfilledInboundPayments,
          paymentIntent.id,
          inboundPaymentId
        );
      } else if (inboundPayment.state !== 'FULFILLED') {
        this._logger.debug(
          `Inbound payment ${inboundPaymentId} already ${inboundPayment.state}`
        );
        return [];
      }

      return [
        new InboundPaymentFulfilledEvent(
          {
            paymentIntentId: paymentIntent.id,
            inboundPaymentId: inboundPayment.id,
            packetId: inboundPayment.packetId,
            peerId: inboundPayment.peerId,
            requestId: cmd.requestId,
            ledgerTransferId: inboundPayment.ledgerTransferId,
            receiveAmount: String(inboundPayment.receiveAmount),
            receiveAssetCode: paymentIntent.assetCode,
            receiveAssetScale: paymentIntent.assetScale,
            state: inboundPayment.state
          },
          cmd.requestId
        )
      ];
    } catch (err) {
      return [this._toInboundPaymentFailedEvent(cmd, err)];
    }
  }

  // Idempotent: no-op if the inbound payment is already FINALIZED.
  private handleFinalizeInboundPaymentCommand(
    cmd: FinalizeInboundPaymentCmd
  ): IMessage[] {
    const { inboundPaymentId, paymentIntentId } = cmd.payload;
    this._logger.debug(
      `handleFinalizeInboundPaymentCommand — inboundPaymentId: ${inboundPaymentId} paymentIntentId: ${paymentIntentId}`
    );

    try {
      const paymentIntent = this._getPaymentIntent(paymentIntentId);
      const hadEnded = paymentIntent.state !== 'CREATED';
      const hadReceivedNothing = paymentIntent.receivedAmount === 0n;
      const { finalized, inboundPayment } =
        paymentIntent.finalizeInboundPayment({ id: inboundPaymentId });
      if (!finalized) {
        this._logger.debug(
          `Inbound payment ${inboundPaymentId} already FINALIZED`
        );
        return [];
      }

      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
      this._appendToMap(
        this.finalizedInboundPayments,
        paymentIntent.id,
        inboundPaymentId
      );

      const events: IMessage[] = [
        new InboundPaymentFinalizedEvent(
          {
            paymentIntentId: paymentIntent.id,
            inboundPaymentId: inboundPayment.id,
            packetId: inboundPayment.packetId,
            peerId: inboundPayment.peerId,
            sourceAmount: String(inboundPayment.sourceAmount),
            receiveAmount: String(inboundPayment.receiveAmount),
            receiveAssetCode: paymentIntent.assetCode,
            receiveAssetScale: paymentIntent.assetScale,
            state: inboundPayment.state
          },
          cmd.requestId
        )
      ];
      if (paymentIntent.state === 'EXPIRED' && hadReceivedNothing) {
        // The FSP is not notified of an intent that expires with nothing
        // received, so this is its one final notice.
        this.lateExpiryNotices.set(paymentIntent.id, cmd.requestId);
      } else if (hadEnded && !this.lateExpiryNotices.has(paymentIntent.id)) {
        // The FSP already has its one final notice, without this money.
        this._logger.error(
          `Inbound payment ${inboundPaymentId} was credited after payment intent ${paymentIntent.id} ended as ${paymentIntent.state}: its final amount left out ${inboundPayment.receiveAmount}`
        );
      } else if (!hadEnded) {
        events.push(...this._recordCompletion(paymentIntent, cmd.requestId));
      }
      return events;
    } catch (err) {
      return [this._toInboundPaymentFailedEvent(cmd, err)];
    }
  }

  private _getPaymentIntent(paymentIntentId: string): PaymentIntent {
    const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
    if (!paymentIntentObj) {
      throw new PaymentIntentNotFoundError(
        `Payment intent ${paymentIntentId} not found`
      );
    }
    return PaymentIntent.fromObject(paymentIntentObj);
  }

  private _toStepFailedPayload(
    paymentIntent: PaymentIntent,
    inboundPayment: IInboundPayment,
    requestId: string
  ): InboundPaymentStepFailedPayload {
    return {
      paymentIntentId: paymentIntent.id,
      inboundPaymentId: inboundPayment.id,
      packetId: inboundPayment.packetId,
      peerId: inboundPayment.peerId,
      requestId,
      ledgerTransferId: inboundPayment.ledgerTransferId,
      receiveAssetCode: paymentIntent.assetCode,
      reason: inboundPayment.failReason ?? 'Inbound payment failed',
      state: inboundPayment.state
    };
  }

  private _toInboundPaymentFailedEvent(
    cmd:
      | AcceptInboundPaymentCmd
      | FailInboundPaymentCmd
      | MarkInboundPaymentFulfilledCmd
      | FinalizeInboundPaymentCmd,
    err: unknown
  ): InboundPaymentFailedEvent {
    const { paymentIntentId, inboundPaymentId } = cmd.payload;
    this._logger.error(
      `${cmd.msgName} failed — inboundPaymentId: ${inboundPaymentId} paymentIntentId: ${paymentIntentId} error: ${(err as Error).message}`
    );
    return new InboundPaymentFailedEvent(
      { paymentIntentId, inboundPaymentId, ...getErrorDetails(err) },
      cmd.requestId
    );
  }

  private async handleCancelPaymentCommand(cmd: CancelPaymentCmd) {
    this._logger.debug(
      `handleCancelPaymentCommand — paymentId: ${cmd.payload.id} paymentIntentId: ${cmd.payload.paymentIntentId}`
    );
    const { id: paymentId, paymentIntentId, reason } = cmd.payload;

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);
      const payment = paymentIntent.cancelPayment({ id: paymentId, reason });
      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
      this._appendToMap(this.cancelledPayments, paymentIntent.id, paymentId);

      return new PaymentCancelledEvent(
        {
          id: paymentId,
          grantId: payment.grantId,
          debitAmountValue: String(payment.debitAmount),
          receiveAmountValue: String(payment.receiveAmount),
          createdAt: payment.createdAt.toISOString()
        },
        cmd.requestId
      );
    } catch (err) {
      return new PaymentCancelFailedEvent(
        {
          paymentIntentId: cmd.payload.paymentIntentId,
          grantId: this._grantIdForPayment(
            cmd.payload.paymentIntentId,
            cmd.payload.id
          ),
          ...getErrorDetails(err)
        },
        cmd.requestId
      );
    }
  }

  // Idempotent: no-op unless the intent is CREATED. Also while packets are still
  // to be credited: the intent stays CREATED, so the next expiry check asks again.
  private handleExpirePaymentIntentCommand(
    cmd: ExpirePaymentIntentCmd
  ): IMessage[] {
    const { paymentIntentId } = cmd.payload;
    this._logger.debug(
      `handleExpirePaymentIntentCommand — paymentIntentId: ${paymentIntentId}`
    );

    const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
    if (!paymentIntentObj) {
      this._logger.warn(
        `Cannot expire payment intent ${paymentIntentId}: not found`
      );
      return [];
    }

    const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);
    if (!paymentIntent.expire()) {
      this._logger.debug(
        `Payment intent ${paymentIntentId} not expired: state ${paymentIntent.state}, ${paymentIntent.uncreditedPaymentIds.length} uncredited inbound payment(s)`
      );
      return [];
    }
    this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
    this.expiredPaymentIntentIds.push(paymentIntent.id);
    this._logUncredited(paymentIntent);

    return [
      new PaymentIntentExpiredEvent(
        this._toExpiredPayload(paymentIntent.toObject()),
        cmd.requestId
      )
    ];
  }

  // Idempotent: no-op unless the payment is SENDING.
  private handleExpireRemotePaymentCommand(
    cmd: ExpireRemotePaymentCmd
  ): IMessage[] {
    const { paymentIntentId, paymentId } = cmd.payload;
    this._logger.debug(
      `handleExpireRemotePaymentCommand — paymentId: ${paymentId} paymentIntentId: ${paymentIntentId}`
    );

    try {
      const paymentIntentObj = this.paymentIntentMap.get(paymentIntentId);
      if (!paymentIntentObj) {
        throw new PaymentIntentNotFoundError(
          `Payment intent ${paymentIntentId} not found`
        );
      }

      const paymentIntent = PaymentIntent.fromObject(paymentIntentObj);
      const { expired, payment } = paymentIntent.expireRemotePayment({
        id: paymentId
      });
      if (!expired) {
        this._logger.debug(
          `Payment ${paymentId} not expired: state ${payment.state}`
        );
        return [];
      }
      // Only a SENDING remote payment expires, and prepare set both of these.
      if (!payment.ledgerTransferId || !payment.expiresAt) {
        throw new Error(
          `Payment ${paymentId} is missing ledgerTransferId or expiresAt at expiry`
        );
      }
      this.paymentIntentMap.set(paymentIntent.id, paymentIntent.toObject());
      this._appendToMap(
        this.expiredRemotePayments,
        paymentIntent.id,
        paymentId
      );

      return [
        new PaymentExpiredEvent(
          {
            paymentIntentId: paymentIntent.id,
            paymentId: payment.id,
            ledgerTransferId: payment.ledgerTransferId,
            peerId: payment.peerId,
            requestId: cmd.requestId,
            debitAmount: String(payment.debitAmount),
            assetCode: payment.assetCode,
            assetScale: payment.assetScale,
            expiresAt: payment.expiresAt
          },
          cmd.requestId
        )
      ];
    } catch (err) {
      this._logger.warn(
        `Cannot expire payment ${paymentId} of payment intent ${paymentIntentId}: ${(err as Error).message}`
      );
      return [];
    }
  }

  private _grantIdForPayment(
    paymentIntentId: string,
    paymentId: string
  ): string | undefined {
    return this.paymentIntentMap
      .get(paymentIntentId)
      ?.sentPayments.find((payment) => payment.id === paymentId)?.grantId;
  }

  private async _importRemotePaymentIntents(
    remoteUrlByProposedId: Map<string, string>,
    existingByUrl: Array<{ id: string; remoteUrl: string }>
  ): Promise<void> {
    if (remoteUrlByProposedId.size === 0) return;

    // map url to existing DB id for cross-batch dedup
    const dbIdByUrl = new Map<string, string>();
    for (const { id, remoteUrl } of existingByUrl) {
      dbIdByUrl.set(remoteUrl, id);
    }

    // load existing intents from DB that weren't already prefetched by their own ID
    const dbIdsToLoad = [...new Set(dbIdByUrl.values())].filter(
      (id) => !this.paymentIntentMap.has(id)
    );
    if (dbIdsToLoad.length > 0) {
      const loaded = await this._repo.fetchByIdsWithPayments(dbIdsToLoad);
      for (const intent of loaded) {
        this.paymentIntentMap.set(intent.id, intent);
      }
    }

    // map url to an authoritative ID for inter-batch dedupe.
    // for new URLs, first proposed ID in the batch becomes the intent's ID.
    const canonicalIdByUrl = new Map<string, string>();
    for (const [proposedId, url] of remoteUrlByProposedId) {
      if (!dbIdByUrl.has(url) && !canonicalIdByUrl.has(url)) {
        canonicalIdByUrl.set(url, proposedId);
      }
    }

    // fetch the payment intents
    const fetchResults = await Promise.all(
      [...canonicalIdByUrl.entries()].map(async ([url, canonicalId]) => {
        this._logger.debug(
          `_importRemotePaymentIntents — fetching url: ${url} canonicalId: ${canonicalId}`
        );
        try {
          const remotePaymentIntent =
            await this._remotePaymentIntentService.fetchPaymentIntent(url);
          this._logger.debug(
            `_importRemotePaymentIntents — fetched url: ${url} assetCode: ${remotePaymentIntent.assetCode}`
          );
          return { canonicalId, url, remotePaymentIntent, error: null };
        } catch (err) {
          this._logger.debug(
            `_importRemotePaymentIntents — fetch failed url: ${url} error: ${(err as Error).message}`
          );
          return {
            canonicalId,
            url,
            remotePaymentIntent: null,
            error: err as Error
          };
        }
      })
    );

    for (const {
      canonicalId,
      url,
      remotePaymentIntent,
      error
    } of fetchResults) {
      if (error) {
        this.remotePaymentIntentFetchErrors.set(canonicalId, error);
      } else {
        const entity = PaymentIntent.create(
          canonicalId,
          undefined,
          remotePaymentIntent.receiverWalletAddress,
          PaymentIntentDestination.REMOTE,
          remotePaymentIntent.assetCode,
          remotePaymentIntent.assetScale,
          remotePaymentIntent.expiresAt
            ? remotePaymentIntent.expiresAt.toISOString()
            : null,
          remotePaymentIntent.incomingAmount ?? null,
          remotePaymentIntent.receivedAmount,
          remotePaymentIntent.destinationIlpAddress,
          url,
          undefined,
          remotePaymentIntent.state
        );
        this.paymentIntentMap.set(canonicalId, entity.toObject());
        this.newPaymentIntentIds.push(canonicalId);
        this.remoteStreamCredentials.set(canonicalId, {
          destinationIlpAddress: remotePaymentIntent.destinationIlpAddress,
          sharedSecret: remotePaymentIntent.sharedSecret
        });
      }
    }

    // alias every duplicate proposed ID to the resolved intent/error so the
    // handler can look up using the proposed (but ultimately discarded) ID from the command
    for (const [proposedId, url] of remoteUrlByProposedId) {
      const resolvedId = dbIdByUrl.get(url) ?? canonicalIdByUrl.get(url);
      if (!resolvedId || resolvedId === proposedId) continue;

      const resolvedIntent = this.paymentIntentMap.get(resolvedId);
      if (resolvedIntent) {
        this.paymentIntentMap.set(proposedId, resolvedIntent);
      }
      const resolvedError = this.remotePaymentIntentFetchErrors.get(resolvedId);
      if (resolvedError) {
        this.remotePaymentIntentFetchErrors.set(proposedId, resolvedError);
      }
      const resolvedCredentials = this.remoteStreamCredentials.get(resolvedId);
      if (resolvedCredentials) {
        this.remoteStreamCredentials.set(proposedId, resolvedCredentials);
      }
    }
  }

  private _toCompletedPayload(
    paymentIntent: IPaymentIntent
  ): PaymentIntentCompletedPayload {
    if (paymentIntent.destination !== 'LOCAL') {
      throw new InvalidPaymentIntentError(
        `Payment intent ${paymentIntent.id} is not LOCAL`
      );
    }
    const localPaymentIntent = paymentIntent as ILocalPaymentIntent;
    return {
      id: localPaymentIntent.id,
      createdAt: localPaymentIntent.createdAt,
      expiresAt: localPaymentIntent.expiresAt,
      receivedAmount: String(localPaymentIntent.receivedAmount),
      incomingAmount:
        localPaymentIntent.incomingAmount != null
          ? String(localPaymentIntent.incomingAmount)
          : null,
      state: localPaymentIntent.state,
      receiverWalletAddress: localPaymentIntent.receiverWalletAddress,
      receiverWalletAddressId: localPaymentIntent.receiverWalletAddressId,
      destination: localPaymentIntent.destination,
      destinationIlpAddress: localPaymentIntent.destinationIlpAddress,
      assetCode: localPaymentIntent.assetCode,
      assetScale: localPaymentIntent.assetScale,
      metadata: localPaymentIntent.metadata
    };
  }

  private _toExpiredPayload(
    paymentIntent: IPaymentIntent
  ): PaymentIntentExpiredPayload {
    return {
      id: paymentIntent.id,
      createdAt: paymentIntent.createdAt,
      expiresAt: paymentIntent.expiresAt,
      receivedAmount: String(paymentIntent.receivedAmount),
      incomingAmount:
        paymentIntent.incomingAmount != null
          ? String(paymentIntent.incomingAmount)
          : null,
      state: paymentIntent.state,
      receiverWalletAddress: paymentIntent.receiverWalletAddress,
      receiverWalletAddressId: paymentIntent.receiverWalletAddressId,
      destination: paymentIntent.destination,
      destinationIlpAddress: paymentIntent.destinationIlpAddress,
      assetCode: paymentIntent.assetCode,
      assetScale: paymentIntent.assetScale,
      metadata: paymentIntent.metadata
    };
  }

  /**
   * STREAM credentials for a remote incoming payment, as a pair.
   *
   * `sharedSecret` is derived from the connection token embedded in
   * `destinationIlpAddress`, and the OP server re-mints that token on every
   * fetch. Pairing an address stored at import time with a secret from a later
   * fetch produces a packet the receiver cannot decrypt, and it answers F06.
   * So both fields always come from the same response — never from the payment
   * intent for one and a fetch for the other.
   */
  private async _resolveRemoteStreamCredentials(
    paymentIntentId: string,
    remoteUrl?: string
  ): Promise<IRemoteStreamCredentials> {
    const cached = this.remoteStreamCredentials.get(paymentIntentId);
    if (cached) return cached;

    if (!remoteUrl) {
      throw new Error(
        `Payment intent ${paymentIntentId} is missing remoteUrl; cannot fetch STREAM credentials`
      );
    }

    const remoteDetails =
      await this._remotePaymentIntentService.fetchPaymentIntent(remoteUrl);
    const credentials = {
      destinationIlpAddress: remoteDetails.destinationIlpAddress,
      sharedSecret: remoteDetails.sharedSecret
    };
    this.remoteStreamCredentials.set(paymentIntentId, credentials);
    return credentials;
  }

  private _collectIlpAddress(
    cmd: CreateQuoteCmd | CreatePaymentCmd,
    into: Set<string>
  ): void {
    const { paymentIntentId } = cmd.payload;
    if (this.remotePaymentIntentFetchErrors.has(paymentIntentId)) return;
    const intent = this.paymentIntentMap.get(paymentIntentId);
    if (!intent) return;
    if (intent.destination !== PaymentIntentDestination.REMOTE) return;
    if (!intent.destinationIlpAddress) return;
    into.add(intent.destinationIlpAddress);
  }

  private _collectFxLookup(
    cmd: CompleteRemoteQuoteCmd,
    into: Map<string, IFxRateRequest>
  ): void {
    const { paymentIntentId, quoteId } = cmd.payload;
    const intent = this.paymentIntentMap.get(paymentIntentId);
    if (!intent) return;
    const quote = intent.quotes.find((q) => q.id === quoteId);
    if (!quote || quote.state !== 'PENDING') return;
    if (!quote.route) return;
    const { peerId, peerAssetCode, senderAssetCode } = quote.route;
    if (senderAssetCode === peerAssetCode) return;
    const direction: 'source' | 'destination' = quote.debitAmount
      ? 'source'
      : 'destination';
    const key = fxKey(peerId, direction, senderAssetCode);
    if (!into.has(key)) {
      into.set(
        key,
        direction === 'source'
          ? { peerId, sourceAssetCode: senderAssetCode }
          : { peerId, destinationAssetCode: senderAssetCode }
      );
    }
  }

  private _collectInboundFxLookup(
    payload: { paymentIntentId: string; peerId: string },
    peerAssetCode: string | undefined,
    into: Map<string, IFxRateRequest>
  ): void {
    const { paymentIntentId, peerId } = payload;
    // peer not resolved (missing/errored PAL lookup) — the command handler
    // will fail the quote; nothing to prefetch here.
    if (!peerAssetCode) return;
    const intent = this.paymentIntentMap.get(paymentIntentId);
    if (!intent) return;
    if (peerAssetCode === intent.assetCode) return;
    const key = fxKey(peerId, 'source', peerAssetCode);
    if (!into.has(key)) {
      into.set(key, { peerId, sourceAssetCode: peerAssetCode });
    }
  }

  private _collectIntraAseFxLookup(
    paymentIntentId: string,
    senderWalletAddressId: string,
    into: Map<string, IFxRateRequest>
  ): void {
    const walletAddress = this.walletAddressMap.get(senderWalletAddressId);
    if (!walletAddress) return;
    const intent = this.paymentIntentMap.get(paymentIntentId);
    if (!intent) return;
    if (intent.destination !== PaymentIntentDestination.LOCAL) return;
    const sourceAssetCode = walletAddress.assetCode;
    const destinationAssetCode = intent.assetCode;
    if (sourceAssetCode === destinationAssetCode) return;
    const key = intraFxKey(sourceAssetCode, destinationAssetCode);
    if (!into.has(key)) {
      into.set(key, { sourceAssetCode, destinationAssetCode });
    }
  }

  private _getIntraAseRate(
    sourceAssetCode: string,
    destinationAssetCode: string
  ): number {
    if (sourceAssetCode === destinationAssetCode) return 1;
    const key = intraFxKey(sourceAssetCode, destinationAssetCode);
    const fxFetchError = this.fxRateFetchErrors.get(key);
    if (fxFetchError) throw fxFetchError;
    const rate = this.fxRateMap.get(key) ?? null;
    if (rate == null) {
      throw new RatesError('Could not get rates during quoting');
    }
    return rate;
  }

  private _appendToMap(
    map: Map<string, string[]>,
    paymentIntentId: string,
    idToAppend: string
  ) {
    if (!map.has(paymentIntentId)) {
      map.set(paymentIntentId, []);
    }

    map.get(paymentIntentId)?.push(idToAppend);
  }

  /**
   * The payments named by `ids`, projected for storage. One pass, with a set
   * for the id lookup — flush does this for every update group.
   */
  private _collectPayments<T>(
    payments: ISentPayment[],
    ids: string[],
    project: (payment: ISentPayment) => T
  ): T[] {
    const wanted = new Set(ids);
    const collected: T[] = [];
    for (const payment of payments) {
      if (wanted.has(payment.id)) {
        collected.push(project(payment));
      }
    }
    return collected;
  }

  /** As `_collectPayments`, for groups whose columns only remote payments have. */
  private _collectRemotePayments<T>(
    payments: ISentPayment[],
    ids: string[],
    project: (payment: IRemoteSentPayment) => T
  ): T[] {
    const wanted = new Set(ids);
    const collected: T[] = [];
    for (const payment of payments) {
      if (wanted.has(payment.id) && isRemoteSentPayment(payment)) {
        collected.push(project(payment));
      }
    }
    return collected;
  }

  public async flush() {
    const promises = [];

    if (this.newPaymentIntentIds.length > 0) {
      const newEntities = [];
      for (const id of this.newPaymentIntentIds) {
        const paymentIntent = this.paymentIntentMap.get(id);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${id} missing from paymentIntentMap during flush (payment intents)`
          );
          continue;
        }

        newEntities.push(paymentIntent);
      }

      promises.push(this._repo.storeMany(newEntities));
    }

    if (this.completedPaymentIntentIds.length > 0) {
      const completedEntities: { id: string; state: PaymentIntentState }[] = [];
      for (const id of this.completedPaymentIntentIds) {
        const paymentIntent = this.paymentIntentMap.get(id);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${id} missing from paymentIntentMap during flush (completed payment intents)`
          );
          continue;
        }

        completedEntities.push({
          id: paymentIntent.id,
          state: paymentIntent.state
        });
      }

      promises.push(this._repo.storeCompletedPaymentIntents(completedEntities));
    }

    // New intents are inserted with their quotes via storeMany. Existing
    // intents get a full $set of the quotes array from the in-memory aggregate.
    if (this.updatedQuotePaymentIntentIds.size > 0) {
      const newIds = new Set(this.newPaymentIntentIds);
      const paymentIntents: IPaymentIntent[] = [];
      for (const paymentIntentId of this.updatedQuotePaymentIntentIds) {
        if (newIds.has(paymentIntentId)) continue;

        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (quotes)`
          );
          continue;
        }

        paymentIntents.push(paymentIntent);
      }

      if (paymentIntents.length > 0) {
        promises.push(this._repo.storeQuotes(paymentIntents));
      }
    }

    if (this.newSentPaymentsMap.size > 0) {
      const updates: {
        paymentIntent: IPaymentIntent;
        paymentIds: string[];
      }[] = [];
      for (const [
        paymentIntentId,
        paymentIds
      ] of this.newSentPaymentsMap.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (payments)`
          );
          continue;
        }

        updates.push({ paymentIntent, paymentIds });
      }

      promises.push(this._repo.storeSentPayments(updates));
    }

    if (this.newInboundPayments.size > 0) {
      const updates: {
        paymentIntent: IPaymentIntent;
        inboundPaymentIds: string[];
      }[] = [];
      for (const [
        paymentIntentId,
        inboundPaymentIds
      ] of this.newInboundPayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (inbound payments)`
          );
          continue;
        }

        updates.push({ paymentIntent, inboundPaymentIds });
      }

      promises.push(this._repo.storeInboundPayments(updates));
    }

    if (this.acceptedInboundPayments.size > 0) {
      const updates: {
        inboundPayments: {
          id: string;
          state: InboundPaymentState;
          ledgerTransferId: string;
        }[];
      }[] = [];

      for (const [
        paymentIntentId,
        inboundPaymentIds
      ] of this.acceptedInboundPayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (accepted inbound payments)`
          );
          continue;
        }

        updates.push({
          inboundPayments: paymentIntent.inboundPayments
            .filter((rp) => inboundPaymentIds.includes(rp.id))
            .map((rp) => ({
              id: rp.id,
              state: rp.state,
              ledgerTransferId: rp.ledgerTransferId
            }))
        });
      }

      promises.push(this._repo.storeAcceptedInboundPayments(updates));
    }

    if (this.failedInboundPayments.size > 0) {
      const updates: {
        inboundPayments: {
          id: string;
          state: InboundPaymentState;
          failReason?: string;
        }[];
      }[] = [];

      for (const [
        paymentIntentId,
        inboundPaymentIds
      ] of this.failedInboundPayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (failed inbound payments)`
          );
          continue;
        }

        updates.push({
          inboundPayments: paymentIntent.inboundPayments
            .filter((rp) => inboundPaymentIds.includes(rp.id))
            .map((rp) => ({
              id: rp.id,
              state: rp.state,
              failReason: rp.failReason
            }))
        });
      }

      promises.push(this._repo.storeFailedInboundPayments(updates));
    }

    if (this.fulfilledInboundPayments.size > 0) {
      const updates: {
        inboundPayments: { id: string; state: InboundPaymentState }[];
      }[] = [];

      for (const [
        paymentIntentId,
        inboundPaymentIds
      ] of this.fulfilledInboundPayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (fulfilled inbound payments)`
          );
          continue;
        }

        updates.push({
          inboundPayments: paymentIntent.inboundPayments
            .filter((rp) => inboundPaymentIds.includes(rp.id))
            .map((rp) => ({ id: rp.id, state: rp.state }))
        });
      }

      promises.push(this._repo.storeFulfilledInboundPayments(updates));
    }

    if (this.finalizedInboundPayments.size > 0) {
      const updates: {
        paymentIntent: {
          id: string;
          receivedAmount: bigint;
          state: PaymentIntentState;
          completionDueAt?: Date;
          completionRequestId?: string;
        };
        inboundPayments: { id: string; state: InboundPaymentState }[];
      }[] = [];

      for (const [
        paymentIntentId,
        inboundPaymentIds
      ] of this.finalizedInboundPayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (finalized inbound payments)`
          );
          continue;
        }

        updates.push({
          paymentIntent: {
            id: paymentIntent.id,
            state: paymentIntent.state,
            receivedAmount: paymentIntent.receivedAmount,
            completionDueAt: paymentIntent.completionDueAt,
            completionRequestId: paymentIntent.completionRequestId
          },
          inboundPayments: paymentIntent.inboundPayments
            .filter((rp) => inboundPaymentIds.includes(rp.id))
            .map((rp) => ({ id: rp.id, state: rp.state }))
        });
      }

      promises.push(this._repo.storeFinalizedInboundPayments(updates));
    }

    if (this.completedLocalPayments.size > 0) {
      const updates: {
        paymentIntent: {
          id: string;
          receivedAmount: bigint;
          state: PaymentIntentState;
          completionDueAt?: Date;
          completionRequestId?: string;
        };
        sentPayments: {
          id: string;
          state: SentPaymentState;
          sentAmount: bigint;
        }[];
      }[] = [];

      for (const [
        paymentIntentId,
        paymentIds
      ] of this.completedLocalPayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (payments)`
          );
          continue;
        }

        updates.push({
          paymentIntent: {
            id: paymentIntent.id,
            state: paymentIntent.state,
            receivedAmount: paymentIntent.receivedAmount,
            completionDueAt: paymentIntent.completionDueAt,
            completionRequestId: paymentIntent.completionRequestId
          },
          sentPayments: this._collectPayments(
            paymentIntent.sentPayments,
            paymentIds,
            (p) => ({ id: p.id, state: p.state, sentAmount: p.sentAmount })
          )
        });
      }

      promises.push(this._repo.storeCompletedLocalPayments(updates));
    }

    if (this.completedRemotePayments.size > 0) {
      const updates: {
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
      }[] = [];

      for (const [
        paymentIntentId,
        paymentIds
      ] of this.completedRemotePayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (completed remote payments)`
          );
          continue;
        }

        updates.push({
          paymentIntent: {
            id: paymentIntent.id,
            state: paymentIntent.state,
            receivedAmount: paymentIntent.receivedAmount
          },
          sentPayments: this._collectPayments(
            paymentIntent.sentPayments,
            paymentIds,
            (p) => ({ id: p.id, state: p.state, sentAmount: p.sentAmount })
          )
        });
      }

      promises.push(this._repo.storeCompletedRemotePayments(updates));
    }

    if (this.approvedRemotePayments.size > 0) {
      const updates: {
        sentPayments: { id: string; state: SentPaymentState }[];
      }[] = [];

      for (const [
        paymentIntentId,
        paymentIds
      ] of this.approvedRemotePayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (approved remote payments)`
          );
          continue;
        }

        updates.push({
          sentPayments: this._collectPayments(
            paymentIntent.sentPayments,
            paymentIds,
            (p) => ({ id: p.id, state: p.state })
          )
        });
      }

      promises.push(this._repo.storeApprovedRemotePayments(updates));
    }

    if (this.sendingRemotePayments.size > 0) {
      const updates: {
        sentPayments: {
          id: string;
          state: SentPaymentState;
          ledgerTransferId: string;
          expiresAt: Date;
        }[];
      }[] = [];

      for (const [
        paymentIntentId,
        paymentIds
      ] of this.sendingRemotePayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (sending remote payments)`
          );
          continue;
        }

        updates.push({
          sentPayments: this._collectRemotePayments(
            paymentIntent.sentPayments,
            paymentIds,
            (p) => ({
              id: p.id,
              state: p.state,
              ledgerTransferId: p.ledgerTransferId ?? '',
              // prepare() always sets it; no fallback, since a made-up expiry
              // would expire the payment early
              expiresAt: p.expiresAt!
            })
          )
        });
      }

      promises.push(this._repo.storeSendingRemotePayments(updates));
    }

    if (this.confirmedRemotePayments.size > 0) {
      const updates: {
        sentPayments: { id: string; state: SentPaymentState }[];
      }[] = [];

      for (const [
        paymentIntentId,
        paymentIds
      ] of this.confirmedRemotePayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (confirmed remote payments)`
          );
          continue;
        }

        updates.push({
          sentPayments: this._collectPayments(
            paymentIntent.sentPayments,
            paymentIds,
            (p) => ({ id: p.id, state: p.state })
          )
        });
      }

      promises.push(this._repo.storeConfirmedRemotePayments(updates));
    }

    if (this.rejectedRemotePayments.size > 0) {
      const updates: {
        sentPayments: {
          id: string;
          state: SentPaymentState;
          failReason?: string;
          sentAmount: bigint;
        }[];
      }[] = [];

      for (const [
        paymentIntentId,
        paymentIds
      ] of this.rejectedRemotePayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (rejected remote payments)`
          );
          continue;
        }

        updates.push({
          sentPayments: this._collectRemotePayments(
            paymentIntent.sentPayments,
            paymentIds,
            (p) => ({
              id: p.id,
              state: p.state,
              failReason: p.failReason,
              sentAmount: p.sentAmount
            })
          )
        });
      }

      promises.push(this._repo.storeRejectedRemotePayments(updates));
    }

    if (this.failedRemotePayments.size > 0) {
      const updates: {
        sentPayments: {
          id: string;
          state: SentPaymentState;
          failReason?: string;
        }[];
      }[] = [];

      for (const [
        paymentIntentId,
        paymentIds
      ] of this.failedRemotePayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (failed remote payments)`
          );
          continue;
        }

        updates.push({
          sentPayments: this._collectRemotePayments(
            paymentIntent.sentPayments,
            paymentIds,
            (p) => ({ id: p.id, state: p.state, failReason: p.failReason })
          )
        });
      }

      promises.push(this._repo.storeFailedRemotePayments(updates));
    }

    if (this.expiredPaymentIntentIds.length > 0) {
      const expiredEntities: { id: string; state: PaymentIntentState }[] = [];
      for (const id of this.expiredPaymentIntentIds) {
        const paymentIntent = this.paymentIntentMap.get(id);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${id} missing from paymentIntentMap during flush (expired payment intents)`
          );
          continue;
        }

        expiredEntities.push({
          id: paymentIntent.id,
          state: paymentIntent.state
        });
      }

      promises.push(this._repo.storeExpiredPaymentIntents(expiredEntities));
    }

    if (this.completingPaymentIntentIds.size > 0) {
      const waits: {
        id: string;
        completionDueAt: Date;
        completionRequestId?: string;
      }[] = [];
      for (const id of this.completingPaymentIntentIds) {
        if (
          this.completedLocalPayments.has(id) ||
          this.finalizedInboundPayments.has(id)
        ) {
          continue; // stored above, in the same write as the money
        }
        const paymentIntent = this.paymentIntentMap.get(id);
        if (!paymentIntent?.completionDueAt) {
          this._logger.error(
            `Payment intent ${id} missing from paymentIntentMap during flush (completing payment intents)`
          );
          continue;
        }

        waits.push({
          id: paymentIntent.id,
          completionDueAt: paymentIntent.completionDueAt,
          completionRequestId: paymentIntent.completionRequestId
        });
      }

      if (waits.length > 0) {
        promises.push(this._repo.storeCompletionWaits(waits));
      }
    }

    if (this.expiredRemotePayments.size > 0) {
      const updates: {
        sentPayments: {
          id: string;
          state: SentPaymentState;
          failReason?: string;
        }[];
      }[] = [];

      for (const [
        paymentIntentId,
        paymentIds
      ] of this.expiredRemotePayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (expired remote payments)`
          );
          continue;
        }

        updates.push({
          sentPayments: this._collectRemotePayments(
            paymentIntent.sentPayments,
            paymentIds,
            (p) => ({ id: p.id, state: p.state, failReason: p.failReason })
          )
        });
      }

      promises.push(this._repo.storeExpiredRemotePayments(updates));
    }

    if (this.cancelledPayments.size > 0) {
      const updates: {
        sentPayments: {
          id: string;
          state: SentPaymentState;
          cancelledAt: Date;
          cancelReason?: string;
        }[];
      }[] = [];

      for (const [
        paymentIntentId,
        paymentIds
      ] of this.cancelledPayments.entries()) {
        const paymentIntent = this.paymentIntentMap.get(paymentIntentId);
        if (!paymentIntent) {
          this._logger.error(
            `Payment intent ${paymentIntentId} missing from paymentIntentMap during flush (payments)`
          );
          continue;
        }

        updates.push({
          sentPayments: this._collectPayments(
            paymentIntent.sentPayments,
            paymentIds,
            (p) => ({
              id: p.id,
              state: p.state,
              cancelledAt: p.cancelledAt ?? new Date(),
              cancelReason: p.cancelReason
            })
          )
        });
      }

      promises.push(this._repo.storeCancelledPayments(updates));
    }

    // TODO handle gracefully
    try {
      await Promise.all(promises);
    } finally {
      this.paymentIntentMap.clear();
      this.walletAddressMap.clear(); // TODO: wallet addresses are OK to be cached
      this.newSentPaymentsMap.clear();
      this.newInboundPayments.clear();
      this.acceptedInboundPayments.clear();
      this.failedInboundPayments.clear();
      this.fulfilledInboundPayments.clear();
      this.finalizedInboundPayments.clear();
      this.completedLocalPayments.clear();
      this.approvedRemotePayments.clear();
      this.sendingRemotePayments.clear();
      this.confirmedRemotePayments.clear();
      this.rejectedRemotePayments.clear();
      this.completedRemotePayments.clear();
      this.failedRemotePayments.clear();
      this.cancelledPayments.clear();
      this.expiredRemotePayments.clear();
      this.expiredPaymentIntentIds = [];
      this.completingPaymentIntentIds.clear();
      this.updatedQuotePaymentIntentIds.clear();
      this.newPaymentIntentIds = [];
      this.completedPaymentIntentIds = [];
      this.remotePaymentIntentFetchErrors.clear();
      this.remoteStreamCredentials.clear();
      this.peerMap.clear();
      this.peerFetchErrors.clear();
      this.peersById.clear();
      this.peerByIdFetchErrors.clear();
      this.fxRateMap.clear();
      this.fxRateFetchErrors.clear();
    }
  }
}
