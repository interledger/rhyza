import {
  ILedgerAccount,
  LedgerAccountDtoSerializer,
  LedgerAccountTypes
} from './ledger-account';
import {
  LedgerAccountsCreatedStateEvent,
  LedgerCreatedStateEvent,
  LedgerSnapshotEvent,
  LedgerStateEvent,
  LedgerTransactionRecordedStateEvent,
  LedgerTransferRefusedStateEvent
} from '../messages/events';
import {
  CheckBalanceAndReserveTransferCmd,
  CommitTransferCmd,
  CreateLedgerAccountForAssetCmd,
  CreateLedgerAccountsForPeerCmd,
  DepositToAseCmd,
  DepositToPeerCmd,
  LedgerCommand,
  RejectTransferCmd,
  ReserveTransferCmd,
  WithdrawFromAseCmd,
  WithdrawFromPeerCmd
} from '../messages/commands';
import { CommandMsg, ILogger, MessageTypes } from 'common-types-lib';
import {
  LedgerDomainEvent,
  LedgerOutgoingTransferCommittedEvent,
  LedgerOutgoingTransferRejectedEvent,
  LedgerOutgoingTransferReservedEvent,
  LedgerOutgoingTransferInsufficientFundsErrorEvent,
  ILedgerTransactionDto,
  LedgerAccountCreatedForAssetEvent,
  LedgerAccountCreationForAssetFailedEvent,
  LedgerAccountCreationForPeerFailedEvent,
  LedgerAccountsCreatedForPeerEvent,
  ILedgerDto,
  LedgerIncomingTransferReservedEvent,
  LedgerIncomingTransferCommittedEvent,
  LedgerIncomingTransferRejectedEvent,
  LedgerIncomingTransferInsufficientFundsErrorEvent,
  LedgerOutgoingTransferCheckBalanceAndReserveFailedEvent,
  LedgerOutgoingTransferReserveFailedEvent,
  LedgerHighLevelFailureResponseEventPayload,
  LedgerIncomingTransferReserveFailedEvent,
  LedgerIncomingTransferCheckBalanceAndReserveFailedEvent,
  LedgerHighLevelSuccessResponseEventPayload,
  LedgerOutgoingTransferCommitFailedEvent,
  LedgerOutgoingTransferRejectFailedEvent,
  LedgerIncomingTransferCommitFailedEvent,
  LedgerIncomingTransferRejectFailedEvent,
  LedgerHighLevelSuccessResponseEvent,
  LedgerHighLevelFailureResponseEvent,
  LedgerDepositToPeerFailedEvent,
  LedgerWithdrawFromPeerFailedEvent,
  LedgerLiquidityManagementSuccessEventPayload,
  LedgerLiquidityManagementFailureEventPayload,
  LedgerDepositToAseFailedEvent,
  LedgerDepositToPeerSucceededEvent,
  LedgerDepositToAseSucceededEvent,
  LedgerWithdrawFromAseFailedEvent,
  LedgerWithdrawFromPeerSucceededEvent,
  LedgerWithdrawFromAseSucceededEvent,
  LedgerWithdrawFromPeerFailedWithInsufficientFundsEvent,
  LedgerWithdrawFromAseFailedWithInsufficientFundsEvent
} from 'pal-public-types-lib';
import { amountFromBigIntOfSize, amountToBigIntOfSize } from '../utils';

const DEFAULT_DISPLAY_ASSET_SCALE = 2;

export interface IPendingTransfer {
  transferId: string;
  peerId: string;
  amount: string;
  amountScale: number;
  // Set when only the first of the two entries that settle the transfer is
  // stored: its amount is back with the payer, and has still to move.
  settlingAs?: 'COMMITTED' | 'RELEASED';
}

export interface ISettledTransfer {
  transferId: string;
  // REFUSED: a check-and-reserve refused for low liquidity, which held nothing
  // and refuses again if it comes again (RHY-300).
  outcome: 'COMMITTED' | 'RELEASED' | 'REFUSED';
}

// How many settled or refused transfers a ledger remembers, to recognize a
// command that comes again (RHY-293, RHY-300). Every snapshot holds them all: about 1.5 MB as JSON, or
// 0.4 MB compressed, which fits the 1 MB a Kafka broker takes by default.
//
// A replay of the reserves and commits of more transfers than this can move ALL
// of them again: each forgotten one runs as new, and makes the ledger forget the
// next. So the services that send and handle ledger commands take fewer messages
// than this at a time, and nobody should set their consumer groups back further.
export const MAX_SETTLED_TRANSFERS = 20_000;

export class Ledger {
  private readonly _id: string; // ledger id is the asset code
  private readonly _logger: ILogger;
  private _version: bigint;
  private _assetScale: number;
  private _accounts: ILedgerAccount[];
  private _transactionCount: bigint;
  private _lastSnapshotVersion: bigint;

  private readonly _uncommittedStateEvents: LedgerStateEvent[];
  private readonly _uncommittedDomainEvents: LedgerDomainEvent[];

  private readonly _pendingTransfers: Map<string, IPendingTransfer>;
  private readonly _settledTransfers: Map<string, ISettledTransfer['outcome']>;
  // The ids of _settledTransfers as a ring, whose oldest is at _oldestSettled.
  // Finding the oldest in the Map gets slow once many were deleted from it.
  private readonly _settledIds: string[];
  private _oldestSettled: number;

  private constructor(id: string, assetScale: number, logger: ILogger) {
    this._logger = logger.child(this.constructor.name);
    this._version = 0n; // we start at version 1 because there is already the LedgerCreatedStateEvent
    this._lastSnapshotVersion = 0n;
    this._accounts = [];
    this._uncommittedStateEvents = [];
    this._uncommittedDomainEvents = [];
    this._pendingTransfers = new Map();
    this._settledTransfers = new Map();
    this._settledIds = [];
    this._oldestSettled = 0;
    this._transactionCount = 0n;

    this._id = id;
    this._assetScale = assetScale;
    // this._esRepo = esRepo;
  }

  /**
   * Create a new ledger with the given id and asset scale, should be called only
   * as consequence of the CreateLedgerCmd command
   * @param id
   * @param assetScale
   * @param logger
   * @constructor
   */
  static CreateNewLedger(
    id: string,
    assetScale: number,
    logger: ILogger
  ): Ledger {
    const ledger = new Ledger(id, assetScale, logger);
    ledger._version = 1n;
    return ledger;
  }

  /**
   * Create a new ledger with the given id and asset scale, to be loaded from events
   * @param id
   * @param logger
   * @constructor
   */
  static GetUnloadedLedger(id: string, logger: ILogger): Ledger {
    const ledger = new Ledger(id, 0, logger);
    ledger._version = 0n;
    return ledger;
  }

  // region getters

  get id(): string {
    return this._id;
  }

  get version(): bigint {
    return this._version;
  }

  get assetScale(): number {
    return this._assetScale;
  }

  get lastSnapshotVersion(): bigint {
    return this._lastSnapshotVersion;
  }

  get uncommittedStateEvents(): LedgerStateEvent[] {
    return this._uncommittedStateEvents;
  }

  get uncommittedDomainEvents(): LedgerDomainEvent[] {
    return this._uncommittedDomainEvents;
  }

  get accountsCount(): number {
    return this._accounts.length;
  }

  get transactionsCount(): bigint {
    return this._transactionCount;
  }

  // endregion getters

  // region private helpers

  private _toLedgerAmount(amountStr: string, amountScale: number): bigint {
    return amountToBigIntOfSize(amountStr, amountScale, this._assetScale);
  }
  private _fromLedgerAmount(amount: bigint, targetScale: number): string {
    return amountFromBigIntOfSize(amount, this._assetScale, targetScale);
  }

  private _recordAndApplyStateEvent(event: LedgerStateEvent): void {
    // event version must be resulting agg version (after evt apply
    event.aggregateVersion = (this._version + 1n).toString();
    this._uncommittedStateEvents.push(event);
    this._applyEvent(event);
  }

  private _recordDomainEvent(
    event: LedgerDomainEvent,
    sourceCmd?: CommandMsg
  ): void {
    // propagate requestId
    if (sourceCmd?.requestId) {
      event.requestId = sourceCmd.requestId;
    }
    this._uncommittedDomainEvents.push(event);
  }

  private _getAccount(
    type: LedgerAccountTypes,
    peerId?: string
  ): ILedgerAccount | undefined {
    return this._accounts.find((a) => {
      return (
        a.type === type &&
        (type === 'ASSET_LIQUIDITY_ACCOUNT' || (peerId && a.peerId === peerId))
      );
    });
  }

  private _failHighLevelTransaction(
    cmd:
      | ReserveTransferCmd
      | CheckBalanceAndReserveTransferCmd
      | CommitTransferCmd
      | RejectTransferCmd,
    notFound: 'ACCOUNT' | 'PENDING',
    errorMessage?: string
  ): void {
    const payload: LedgerHighLevelFailureResponseEventPayload = {
      requestId: cmd.payload.requestId,
      transferId: cmd.payload.transferId,
      paymentIntentId: cmd.payload.paymentIntentId,
      paymentId: cmd.payload.paymentId,
      // A failure with its own message isn't a missing account or transfer,
      // so it carries no `notFound`: Payments reads `PENDING` as "nothing is
      // held" (RHY-291), which a refused kept amount doesn't mean.
      ...(errorMessage === undefined
        ? {
            errorMessage: `${notFound === 'ACCOUNT' ? 'Account(s)' : 'PendingTransfer'} not found for ${cmd.msgName}`,
            notFound
          }
        : { errorMessage })
    };

    const direction = cmd.payload.transferDirection;
    let eventType:
      | typeof LedgerHighLevelSuccessResponseEvent
      | typeof LedgerHighLevelFailureResponseEvent;

    if (LedgerCommand.isReserveTransferCmd(cmd)) {
      eventType =
        direction === 'OUTGOING'
          ? LedgerOutgoingTransferReserveFailedEvent
          : LedgerIncomingTransferReserveFailedEvent;
    } else if (LedgerCommand.isCommitTransferCmd(cmd)) {
      eventType =
        direction === 'OUTGOING'
          ? LedgerOutgoingTransferCommitFailedEvent
          : LedgerIncomingTransferCommitFailedEvent;
    } else if (LedgerCommand.isRejectTransferCmd(cmd)) {
      eventType =
        direction === 'OUTGOING'
          ? LedgerOutgoingTransferRejectFailedEvent
          : LedgerIncomingTransferRejectFailedEvent;
    } else if (LedgerCommand.isCheckBalanceAndReserveTransferCmd(cmd)) {
      eventType =
        direction === 'OUTGOING'
          ? LedgerOutgoingTransferCheckBalanceAndReserveFailedEvent
          : LedgerIncomingTransferCheckBalanceAndReserveFailedEvent;
    } else {
      const err = new Error(
        'could not get error event in ledger._failHighLevelTransaction()'
      );
      this._logger.error(err);
      throw err;
    }

    this._recordDomainEvent(new eventType(this._id, payload), cmd);
    this._logger.warn(payload.errorMessage);
  }

  // endregion private helpers

  // region Apply events and snapshot

  private _applySnapshot(snapshot: LedgerSnapshotEvent): void {
    if (
      snapshot.msgType !== MessageTypes.SNAPSHOT_EVENT ||
      snapshot.msgName !== LedgerSnapshotEvent.name
    ) {
      throw new Error('Invalid snapshot event type');
    }

    /*
    Note: when applying snapshots, we don't care about applying the immediately
    next version event, but we do care about leaving the state in the correct version
    after the snapshot is applied.
    */

    // We can only apply a snapshot that is posterior to the current state
    if (this._version >= BigInt(snapshot.aggregateVersion)) {
      throw new Error(
        'Version mismatch - cannot apply snapshot with version that is older than current state version'
      );
    }

    this._assetScale = snapshot.payload.assetScale;
    this._accounts = snapshot.payload.accounts.map(
      LedgerAccountDtoSerializer.fromDTO
    );

    // load pending transfers from the snapshot to the in memory state
    if (
      snapshot.payload.pendingTransfers &&
      snapshot.payload.pendingTransfers.length
    ) {
      snapshot.payload.pendingTransfers.forEach((item) => {
        this._pendingTransfers.set(item.transferId, item);
      });
    }

    // a snapshot from before RHY-293 has neither of these
    snapshot.payload.halfSettledTransfers?.forEach((item) => {
      this._pendingTransfers.set(item.transferId, item);
    });
    snapshot.payload.settledTransfers?.forEach((item) => {
      this._rememberSettled(item.transferId, item.outcome);
    });

    this._lastSnapshotVersion = this._version = BigInt(
      snapshot.aggregateVersion
    );
    this._transactionCount = BigInt(snapshot.payload.transactionCount);

    if (!this.verify()) {
      throw new Error('Ledger failed verification - erroneous state found');
    }

    this._logger.debug(
      `Ledger ${this.id} - loaded snapshot - current version is: ${this.version}, accounts count: ${this.accountsCount}, transactions count: ${this.transactionsCount}, pending transfers count: ${this._pendingTransfers.size}`
    );
  }

  private _applyEvent(
    event: LedgerStateEvent,
    replayed: boolean = false
  ): void {
    if (event.msgType !== MessageTypes.STATE_EVENT)
      throw new Error('Invalid event type');

    if (BigInt(event.aggregateVersion) !== this._version + 1n) {
      if (replayed) return; // ignore older events if replaying
      throw new Error(
        'Event version mismatch, cannot apply event out of order'
      );
    }

    if (LedgerStateEvent.isLedgerCreatedStateEvent(event)) {
      this._applyLedgerCreatedStateEvent(event);
    } else if (LedgerStateEvent.isLedgerAccountsCreatedStateEvent(event)) {
      this._applyLedgerAccountsCreatedStateEvent(event);
    } else if (LedgerStateEvent.isLedgerTransactionRecordedStateEvent(event)) {
      this._applyLedgerTransactionRecordedStateEvent(event);
    } else if (LedgerStateEvent.isLedgerTransferRefusedStateEvent(event)) {
      this._rememberSettled(event.payload.transferId, 'REFUSED');
    } else {
      throw new Error('Invalid event type');
    }

    // aggregate version to event
    this._version = BigInt(event.aggregateVersion);
  }

  private _applyLedgerCreatedStateEvent(event: LedgerCreatedStateEvent): void {
    this._assetScale = event.payload.assetScale;
  }

  private _applyLedgerAccountsCreatedStateEvent(
    event: LedgerAccountsCreatedStateEvent
  ): void {
    const duplicateFound = event.payload.accounts.some((newAccount) => {
      this._accounts.some((acc) => acc.id === newAccount.id);
    });
    if (duplicateFound) {
      throw new Error(
        'Account with that ID already exists, cannot apply event'
      );
    }
    this._accounts.push(
      ...event.payload.accounts.map(LedgerAccountDtoSerializer.fromDTO)
    );
  }

  private _applyLedgerTransactionRecordedStateEvent(
    event: LedgerTransactionRecordedStateEvent
  ): void {
    const drAccount = this._accounts.find(
      (a) => a.id === event.payload.transaction.debitedAccountId
    );
    const crAccount = this._accounts.find(
      (a) => a.id === event.payload.transaction.creditedAccountId
    );
    if (!drAccount || !crAccount) {
      throw new Error('Accounts not found');
    }
    const amount = BigInt(event.payload.transaction.amount);
    drAccount.debitedAmount += amount;
    crAccount.creditedAmount += amount;

    /*
    Add to the pending transfers if a reservation.
    By keeping this here, we're able to track pending transfers
    across restarts/crashes.
    */
    if (
      event.payload.transaction.isReservation &&
      event.payload.transaction.transferId
    ) {
      this._pendingTransfers.set(event.payload.transaction.transferId, {
        transferId: event.payload.transaction.transferId,
        peerId: event.payload.transaction.peerId,
        amount: event.payload.transaction.amount,
        amountScale: event.payload.transaction.amountScale
      });
    }

    // Delete from pending transfers if a reservation void
    if (
      event.payload.transaction.voidsReservation &&
      event.payload.transaction.transferId
    ) {
      const { transferId, originatingCommandName, moreEntriesFollow } =
        event.payload.transaction;
      const outcome =
        originatingCommandName === RejectTransferCmd.name
          ? 'RELEASED'
          : 'COMMITTED';
      // A commit always moves the amount in a second entry. A release does so
      // only if it keeps a part, and then says so. One from before RHY-293
      // didn't, so if only half of it was stored, it counts as released.
      const isFirstOfTwo =
        moreEntriesFollow ||
        (outcome === 'COMMITTED' &&
          drAccount.type === LedgerAccountTypes.SUSPENSE_ACCOUNT);
      const pending = this._pendingTransfers.get(transferId);
      if (isFirstOfTwo) {
        if (pending) {
          this._pendingTransfers.set(transferId, {
            ...pending,
            settlingAs: outcome
          });
        }
      } else {
        this._pendingTransfers.delete(transferId);
        this._rememberSettled(transferId, outcome);
      }
    }

    this._transactionCount++;
  }

  private _rememberSettled(
    transferId: string,
    outcome: ISettledTransfer['outcome']
  ): void {
    if (!this._settledTransfers.has(transferId)) {
      // Once full, the newest id takes the place of the oldest.
      if (this._settledIds.length < MAX_SETTLED_TRANSFERS) {
        this._settledIds.push(transferId);
      } else {
        this._settledTransfers.delete(this._settledIds[this._oldestSettled]);
        this._settledIds[this._oldestSettled] = transferId;
        this._oldestSettled = (this._oldestSettled + 1) % MAX_SETTLED_TRANSFERS;
      }
    }
    this._settledTransfers.set(transferId, outcome);
  }

  // oldest first
  private _getSettledTransfers(): ISettledTransfer[] {
    return [
      ...this._settledIds.slice(this._oldestSettled),
      ...this._settledIds.slice(0, this._oldestSettled)
    ].flatMap((transferId) => {
      const outcome = this._settledTransfers.get(transferId);
      return outcome ? [{ transferId, outcome }] : [];
    });
  }

  // endregion Apply events and snapshot

  // region process commands

  private async _processCreateLedgerAccountForAssetCmd(
    cmd: CreateLedgerAccountForAssetCmd
  ): Promise<void> {
    if (cmd.payload.assetCode !== this._id) {
      this._recordDomainEvent(
        new LedgerAccountCreationForAssetFailedEvent({
          assetCode: cmd.payload.assetCode,
          reason: 'ASSET_CODE_MISMATCH'
        }),
        cmd
      );
      this._logger.warn(
        `Asset code: ${cmd.payload.assetCode} of new account with ID: ${cmd.payload.id} does not match ledger's ID: ${this._id}`
      );
      return;
    }

    const existingAccount = this._accounts.find((a) => a.id === cmd.payload.id);
    if (existingAccount) {
      this._recordDomainEvent(
        new LedgerAccountCreationForAssetFailedEvent({
          assetCode: cmd.payload.assetCode,
          reason: 'DUPLICATE_ACCOUNT_ID'
        }),
        cmd
      );
      this._logger.warn(
        `Account with ID: ${cmd.payload.id} already exists in ledger: ${this._id}`
      );
      return;
    }

    this._recordAndApplyStateEvent(
      new LedgerAccountsCreatedStateEvent(this._id, {
        accounts: [
          {
            id: cmd.payload.id,
            type: LedgerAccountTypes.ASSET_LIQUIDITY_ACCOUNT,
            name: `Asset Account for '${cmd.payload.assetCode}'`,
            assetCode: cmd.payload.assetCode,
            assetDisplayScale: DEFAULT_DISPLAY_ASSET_SCALE,
            debitedAmount: 0n.toString(),
            creditedAmount: 0n.toString(),
            peerId: undefined
          }
        ]
      })
    );

    this._recordDomainEvent(
      new LedgerAccountCreatedForAssetEvent(this._id, {
        id: cmd.payload.id,
        assetCode: cmd.payload.assetCode
      }),
      cmd
    );
  }

  private async _processCreateLedgerAccountsForPeerCmd(
    cmd: CreateLedgerAccountsForPeerCmd
  ): Promise<void> {
    if (cmd.payload.assetCode !== this._id) {
      this._recordDomainEvent(
        new LedgerAccountCreationForPeerFailedEvent({
          peerId: cmd.payload.peerId,
          assetCode: cmd.payload.assetCode,
          reason: 'ASSET_CODE_MISMATCH'
        }),
        cmd
      );
      this._logger.warn(
        `Asset code: ${cmd.payload.assetCode} of account creation comand for peer: ${cmd.payload.peerId} does not match ledger's ID: ${this._id}`
      );
      return;
    }

    const duplicateIdFound = this._accounts.some(
      (acc) =>
        acc.id === cmd.payload.peerLiquidityAccId ||
        acc.id === cmd.payload.peerClearingAccId ||
        acc.id === cmd.payload.aseLiquidityAccId ||
        acc.id === cmd.payload.aseClearingAccId ||
        acc.id === cmd.payload.suspenseAccId
    );

    if (duplicateIdFound) {
      this._recordDomainEvent(
        new LedgerAccountCreationForPeerFailedEvent({
          peerId: cmd.payload.peerId,
          assetCode: cmd.payload.assetCode,
          reason: 'DUPLICATE_ACCOUNT_ID'
        }),
        cmd
      );
      this._logger.warn(
        `Duplicate account id detected while processing CreateLedgerAccountsForPeerCmd for peerId: ${cmd.payload.peerId}`
      );
      return;
    }

    const duplicateForPeerIdFound = this._accounts.some(
      (acc) =>
        acc.peerId === cmd.payload.peerId &&
        acc.assetCode === cmd.payload.assetCode
    );
    if (duplicateForPeerIdFound) {
      this._recordDomainEvent(
        new LedgerAccountCreationForPeerFailedEvent({
          peerId: cmd.payload.peerId,
          assetCode: cmd.payload.assetCode,
          reason: 'DUPLICATE_ACCOUNT_ID'
        }),
        cmd
      );
      this._logger.warn(
        `Duplicate accounts detected for the same peer id and asset code while processing CreateLedgerAccountsForPeerCmd for peerId: ${cmd.payload.peerId} and asset code: ${cmd.payload.assetCode}`
      );
      return;
    }

    const commonStateEventObj = {
      assetCode: cmd.payload.assetCode,
      assetDisplayScale: DEFAULT_DISPLAY_ASSET_SCALE,
      peerId: cmd.payload.peerId,
      debitedAmount: 0n.toString(),
      creditedAmount: 0n.toString()
    };

    this._recordAndApplyStateEvent(
      new LedgerAccountsCreatedStateEvent(this._id, {
        accounts: [
          {
            id: cmd.payload.peerLiquidityAccId,
            type: LedgerAccountTypes.PEER_LIQUIDITY_ACCOUNT,
            name: `Peer Liquidity Account for peer '${cmd.payload.peerId}' and asset '${cmd.payload.assetCode}'`,
            ...commonStateEventObj
          },
          {
            id: cmd.payload.peerClearingAccId,
            type: LedgerAccountTypes.PEER_CLEARING_ACCOUNT,
            name: `Peer Clearing Account for peer '${cmd.payload.peerId}' and asset '${cmd.payload.assetCode}'`,
            ...commonStateEventObj
          },
          {
            id: cmd.payload.aseLiquidityAccId,
            type: LedgerAccountTypes.ASE_LIQUIDITY_ACCOUNT,
            name: `ASE Liquidity Account for peer '${cmd.payload.peerId}' and asset '${cmd.payload.assetCode}'`,
            ...commonStateEventObj
          },
          {
            id: cmd.payload.aseClearingAccId,
            type: LedgerAccountTypes.ASE_CLEARING_ACCOUNT,
            name: `ASE Clearing Account for peer '${cmd.payload.peerId}' and asset '${cmd.payload.assetCode}'`,
            ...commonStateEventObj
          },
          {
            id: cmd.payload.suspenseAccId,
            type: LedgerAccountTypes.SUSPENSE_ACCOUNT,
            name: `Peer Suspense Account for peer '${cmd.payload.peerId}' and asset '${cmd.payload.assetCode}'`,
            ...commonStateEventObj
          }
        ]
      })
    );

    const outputDomainEvent = new LedgerAccountsCreatedForPeerEvent(this._id, {
      peerId: cmd.payload.peerId,
      assetCode: cmd.payload.assetCode,
      peerLiquidityAccId: cmd.payload.peerLiquidityAccId,
      peerClearingAccId: cmd.payload.peerClearingAccId,
      aseLiquidityAccId: cmd.payload.aseLiquidityAccId,
      aseClearingAccId: cmd.payload.aseClearingAccId,
      suspenseAccId: cmd.payload.suspenseAccId
    });

    this._recordDomainEvent(outputDomainEvent, cmd);
  }

  // Idempotent: a transfer id that was already reserved is left alone. While it
  // is held, its event is sent again, in case the first was lost. Once it is
  // settled, nobody waits for that event. One that was refused is refused
  // again, even if there is enough liquidity now: its payment has failed, or
  // fails now if the first refusal's event was lost (RHY-300).
  private _isRepeatedReserve(
    cmd: ReserveTransferCmd | CheckBalanceAndReserveTransferCmd
  ): boolean {
    const { transferId } = cmd.payload;
    const settled = this._settledTransfers.get(transferId);
    if (settled === 'REFUSED') {
      this._logger.info(
        `Ledger ${this._id} - refusing ${cmd.msgName} for transfer ${transferId} again, it was refused for insufficient liquidity`
      );
      this._recordInsufficientLiquidity(cmd);
      return true;
    }
    if (settled) {
      this._logger.info(
        `Ledger ${this._id} - ignoring ${cmd.msgName} for transfer ${transferId}, already ${settled}`
      );
      return true;
    }
    const pending = this._pendingTransfers.get(transferId);
    if (pending?.settlingAs) {
      // It is being settled, so its payment already knows it was reserved.
      this._logger.info(
        `Ledger ${this._id} - ignoring ${cmd.msgName} for transfer ${transferId}, half ${pending.settlingAs}`
      );
      return true;
    }
    if (pending) {
      const amount = this._toLedgerAmount(
        cmd.payload.amount,
        cmd.payload.amountScale
      );
      if (
        pending.peerId !== cmd.payload.peerId ||
        BigInt(pending.amount) !== amount
      ) {
        // Saying it is reserved would let a payment go out with nothing held.
        const errorMessage = `Transfer ${transferId} is already reserved for another peer or amount`;
        this._logger.error(
          `Ledger ${this._id} - ${errorMessage}: held ${pending.amount} of peer ${pending.peerId}, asked ${amount} of peer ${cmd.payload.peerId} for payment ${cmd.payload.paymentId} of intent ${cmd.payload.paymentIntentId}`
        );
        this._failHighLevelTransaction(cmd, 'PENDING', errorMessage);
        return true;
      }
      this._logger.debug(
        `Ledger ${this._id} - transfer ${transferId} already reserved`
      );
      this._recordTransferReserved(cmd);
      return true;
    }
    return false;
  }

  private async _processReserveTransferCmd(
    cmd: ReserveTransferCmd
  ): Promise<void> {
    if (this._isRepeatedReserve(cmd)) return;

    const payerClearingAccount = this._getAccount(
      cmd.payload.transferDirection === 'OUTGOING'
        ? LedgerAccountTypes.ASE_CLEARING_ACCOUNT
        : LedgerAccountTypes.PEER_CLEARING_ACCOUNT,
      cmd.payload.peerId
    );
    const suspenseAccount: ILedgerAccount | undefined = this._getAccount(
      LedgerAccountTypes.SUSPENSE_ACCOUNT,
      cmd.payload.peerId
    );

    if (!payerClearingAccount || !suspenseAccount) {
      this._failHighLevelTransaction(cmd, 'ACCOUNT');
      return;
    }
    // note: we don't need to check that the accounts are of the same asset in the same ledger!

    // validate amount and convert to ledger scale
    const amountForLedger = this._toLedgerAmount(
      cmd.payload.amount,
      cmd.payload.amountScale
    );

    this._recordAndApplyStateEvent(
      new LedgerTransactionRecordedStateEvent(this._id, {
        transaction: {
          id: crypto.randomUUID(),
          originatingCommandName: cmd.msgName,
          debitedAccountId: payerClearingAccount.id,
          creditedAccountId: suspenseAccount.id,
          amount: amountForLedger.toString(),
          amountScale: this._assetScale,
          timestamp: Date.now(),
          isReservation: true,
          voidsReservation: false,
          transferId: cmd.payload.transferId,
          peerId: cmd.payload.peerId
        }
      })
    );

    this._recordTransferReserved(cmd);
  }

  private _recordTransferReserved(
    cmd: ReserveTransferCmd | CheckBalanceAndReserveTransferCmd
  ): void {
    const successPayload: LedgerHighLevelSuccessResponseEventPayload = {
      requestId: cmd.payload.requestId,
      transferId: cmd.payload.transferId,
      paymentIntentId: cmd.payload.paymentIntentId,
      paymentId: cmd.payload.paymentId
    };
    if (cmd.payload.transferDirection === 'OUTGOING') {
      this._recordDomainEvent(
        new LedgerOutgoingTransferReservedEvent(this._id, successPayload),
        cmd
      );
    } else {
      this._recordDomainEvent(
        new LedgerIncomingTransferReservedEvent(this._id, successPayload),
        cmd
      );
    }
  }

  private _recordInsufficientLiquidity(
    cmd: ReserveTransferCmd | CheckBalanceAndReserveTransferCmd
  ): void {
    const failurePayload: LedgerHighLevelFailureResponseEventPayload = {
      requestId: cmd.payload.requestId,
      transferId: cmd.payload.transferId,
      paymentIntentId: cmd.payload.paymentIntentId,
      paymentId: cmd.payload.paymentId,
      errorMessage: 'Insufficient liquidity'
    };
    this._recordDomainEvent(
      cmd.payload.transferDirection === 'OUTGOING'
        ? new LedgerOutgoingTransferInsufficientFundsErrorEvent(
            this._id,
            failurePayload
          )
        : new LedgerIncomingTransferInsufficientFundsErrorEvent(
            this._id,
            failurePayload
          ),
      cmd
    );
  }

  private async _processCheckBalanceAndReserveCmd(
    cmd: CheckBalanceAndReserveTransferCmd
  ): Promise<void> {
    if (this._isRepeatedReserve(cmd)) return;

    const payerClearingAccount = this._getAccount(
      cmd.payload.transferDirection === 'OUTGOING'
        ? LedgerAccountTypes.ASE_CLEARING_ACCOUNT
        : LedgerAccountTypes.PEER_CLEARING_ACCOUNT,
      cmd.payload.peerId
    );
    const payerLiquidityAccount = this._getAccount(
      cmd.payload.transferDirection === 'OUTGOING'
        ? LedgerAccountTypes.ASE_LIQUIDITY_ACCOUNT
        : LedgerAccountTypes.PEER_LIQUIDITY_ACCOUNT,
      cmd.payload.peerId
    );
    const suspenseAccount: ILedgerAccount | undefined = this._getAccount(
      LedgerAccountTypes.SUSPENSE_ACCOUNT,
      cmd.payload.peerId
    );

    if (!payerClearingAccount || !payerLiquidityAccount || !suspenseAccount) {
      this._failHighLevelTransaction(cmd, 'ACCOUNT');
      return;
    }
    // note: we don't need to check that the accounts are of the same asset in the same ledger!

    // validate amount and convert to ledger scale
    const ledgerAmount = this._toLedgerAmount(
      cmd.payload.amount,
      cmd.payload.amountScale
    );

    // check liquidity
    const clearingBalance =
      payerClearingAccount.creditedAmount - payerClearingAccount.debitedAmount;
    const liquidityBalance =
      payerLiquidityAccount.creditedAmount -
      payerLiquidityAccount.debitedAmount;
    const hasLiquidity = clearingBalance + liquidityBalance >= ledgerAmount;

    if (!hasLiquidity) {
      this._logger.warn(
        `Ledger ${this._id} - check balance and reserve transfer failed, insufficient liquidity`
      );
      // Stored, so that it refuses again if it comes again (RHY-300).
      this._recordAndApplyStateEvent(
        new LedgerTransferRefusedStateEvent(this._id, {
          transferId: cmd.payload.transferId,
          peerId: cmd.payload.peerId,
          amount: ledgerAmount.toString(),
          amountScale: this._assetScale,
          timestamp: Date.now()
        })
      );
      this._recordInsufficientLiquidity(cmd);
      return;
    }

    const transactionDTO: ILedgerTransactionDto = {
      id: crypto.randomUUID(),
      originatingCommandName: cmd.msgName,
      debitedAccountId: payerClearingAccount.id,
      creditedAccountId: suspenseAccount.id,
      amount: ledgerAmount.toString(),
      amountScale: this._assetScale,
      timestamp: Date.now(),
      isReservation: true,
      voidsReservation: false,
      transferId: cmd.payload.transferId,
      peerId: cmd.payload.peerId
    };

    this._recordAndApplyStateEvent(
      new LedgerTransactionRecordedStateEvent(this._id, {
        transaction: transactionDTO
      })
    );

    this._recordTransferReserved(cmd);
  }

  private async _processCommitTransferCmd(
    cmd: CommitTransferCmd
  ): Promise<void> {
    if (this._settledTransfers.get(cmd.payload.transferId) === 'COMMITTED') {
      this._logger.debug(
        `Ledger ${this._id} - transfer ${cmd.payload.transferId} already committed`
      );
      this._recordTransferCommitted(cmd);
      return;
    }

    const pendingTransfer = this._pendingTransfers.get(cmd.payload.transferId);
    if (!pendingTransfer || pendingTransfer.settlingAs === 'RELEASED') {
      this._failHighLevelTransaction(cmd, 'PENDING');
      return;
    }

    const payerClearingAccount = this._getAccount(
      cmd.payload.transferDirection === 'OUTGOING'
        ? LedgerAccountTypes.ASE_CLEARING_ACCOUNT
        : LedgerAccountTypes.PEER_CLEARING_ACCOUNT,
      pendingTransfer.peerId
    );
    const payeeClearingAccount = this._getAccount(
      cmd.payload.transferDirection === 'OUTGOING'
        ? LedgerAccountTypes.PEER_CLEARING_ACCOUNT
        : LedgerAccountTypes.ASE_CLEARING_ACCOUNT,
      pendingTransfer.peerId
    );
    const suspenseAccount: ILedgerAccount | undefined = this._getAccount(
      LedgerAccountTypes.SUSPENSE_ACCOUNT,
      pendingTransfer.peerId
    );

    if (!payerClearingAccount || !payeeClearingAccount || !suspenseAccount) {
      this._failHighLevelTransaction(cmd, 'ACCOUNT');
      return;
    }

    // Note: pendingTransfer amounts are already in ledger scale
    const now = Date.now();

    // Skipped if it was already stored, and only the second entry is missing.
    if (!pendingTransfer.settlingAs) {
      this._recordAndApplyStateEvent(
        new LedgerTransactionRecordedStateEvent(this._id, {
          transaction: {
            id: crypto.randomUUID(),
            originatingCommandName: cmd.msgName,
            debitedAccountId: suspenseAccount.id,
            creditedAccountId: payerClearingAccount.id,
            amount: pendingTransfer.amount,
            amountScale: pendingTransfer.amountScale,
            timestamp: now,
            isReservation: false,
            voidsReservation: true,
            transferId: cmd.payload.transferId,
            peerId: pendingTransfer.peerId
          }
        })
      );
    }

    this._recordAndApplyStateEvent(
      new LedgerTransactionRecordedStateEvent(this._id, {
        transaction: {
          id: crypto.randomUUID(),
          originatingCommandName: cmd.msgName,
          debitedAccountId: payerClearingAccount.id,
          creditedAccountId: payeeClearingAccount.id,
          amount: pendingTransfer.amount,
          amountScale: pendingTransfer.amountScale,
          timestamp: now,
          isReservation: false,
          voidsReservation: true,
          transferId: cmd.payload.transferId,
          peerId: pendingTransfer.peerId
        }
      })
    );

    this._recordTransferCommitted(cmd);
  }

  private _recordTransferCommitted(cmd: CommitTransferCmd): void {
    const successPayload: LedgerHighLevelSuccessResponseEventPayload = {
      requestId: cmd.payload.requestId,
      transferId: cmd.payload.transferId,
      paymentIntentId: cmd.payload.paymentIntentId,
      paymentId: cmd.payload.paymentId
    };

    if (cmd.payload.transferDirection === 'OUTGOING') {
      this._recordDomainEvent(
        new LedgerOutgoingTransferCommittedEvent(this._id, successPayload),
        cmd
      );
    } else {
      this._recordDomainEvent(
        new LedgerIncomingTransferCommittedEvent(this._id, successPayload),
        cmd
      );
    }
  }

  private async _processRejectTransferCmd(
    cmd: RejectTransferCmd
  ): Promise<void> {
    if (this._settledTransfers.get(cmd.payload.transferId) === 'RELEASED') {
      this._logger.debug(
        `Ledger ${this._id} - transfer ${cmd.payload.transferId} already released`
      );
      this._recordTransferReleased(cmd);
      return;
    }

    const pendingTransfer = this._pendingTransfers.get(cmd.payload.transferId);
    if (!pendingTransfer || pendingTransfer.settlingAs === 'COMMITTED') {
      this._failHighLevelTransaction(cmd, 'PENDING');
      return;
    }

    const payerClearingAccount = this._getAccount(
      cmd.payload.transferDirection === 'OUTGOING'
        ? LedgerAccountTypes.ASE_CLEARING_ACCOUNT
        : LedgerAccountTypes.PEER_CLEARING_ACCOUNT,
      pendingTransfer.peerId
    );
    const suspenseAccount: ILedgerAccount | undefined = this._getAccount(
      LedgerAccountTypes.SUSPENSE_ACCOUNT,
      pendingTransfer.peerId
    );

    if (!payerClearingAccount || !suspenseAccount) {
      this._failHighLevelTransaction(cmd, 'ACCOUNT');
      return;
    }

    // The part of an outgoing transfer that was sent stays with the peer
    // (RZB-2). It can't be more than was reserved.
    const keptAmount =
      cmd.payload.keptAmount !== undefined &&
      cmd.payload.transferDirection === 'OUTGOING'
        ? this._toLedgerAmount(
            cmd.payload.keptAmount,
            cmd.payload.keptAmountScale ?? pendingTransfer.amountScale
          )
        : 0n;
    const payeeClearingAccount =
      keptAmount > 0n
        ? this._getAccount(
            LedgerAccountTypes.PEER_CLEARING_ACCOUNT,
            pendingTransfer.peerId
          )
        : undefined;
    if (keptAmount > 0n && !payeeClearingAccount) {
      this._failHighLevelTransaction(cmd, 'ACCOUNT');
      return;
    }
    if (keptAmount < 0n || keptAmount > BigInt(pendingTransfer.amount)) {
      this._failHighLevelTransaction(
        cmd,
        'PENDING',
        `Kept amount ${keptAmount} is outside the reserved ${pendingTransfer.amount} for ${cmd.msgName}`
      );
      return;
    }

    if (pendingTransfer.settlingAs && keptAmount === 0n) {
      this._failHighLevelTransaction(
        cmd,
        'PENDING',
        `The half-stored release of ${cmd.payload.transferId} keeps a part, which ${cmd.msgName} doesn't give`
      );
      return;
    }

    // Note: pendingTransfer amounts are already in ledger scale
    const now = Date.now();
    // Skipped if it was already stored, and only the second entry is missing.
    if (!pendingTransfer.settlingAs) {
      this._recordAndApplyStateEvent(
        new LedgerTransactionRecordedStateEvent(this._id, {
          transaction: {
            id: crypto.randomUUID(),
            originatingCommandName: cmd.msgName,
            debitedAccountId: suspenseAccount.id,
            creditedAccountId: payerClearingAccount.id,
            amount: pendingTransfer.amount,
            amountScale: pendingTransfer.amountScale,
            timestamp: now,
            isReservation: false,
            voidsReservation: true,
            transferId: cmd.payload.transferId,
            peerId: pendingTransfer.peerId,
            ...(keptAmount > 0n && { moreEntriesFollow: true })
          }
        })
      );
    }

    if (payeeClearingAccount && keptAmount > 0n) {
      this._recordAndApplyStateEvent(
        new LedgerTransactionRecordedStateEvent(this._id, {
          transaction: {
            id: crypto.randomUUID(),
            originatingCommandName: cmd.msgName,
            debitedAccountId: payerClearingAccount.id,
            creditedAccountId: payeeClearingAccount.id,
            amount: keptAmount.toString(),
            amountScale: pendingTransfer.amountScale,
            timestamp: now,
            isReservation: false,
            voidsReservation: true,
            transferId: cmd.payload.transferId,
            peerId: pendingTransfer.peerId
          }
        })
      );
    }

    this._recordTransferReleased(cmd);
  }

  private _recordTransferReleased(cmd: RejectTransferCmd): void {
    const successPayload: LedgerHighLevelSuccessResponseEventPayload = {
      requestId: cmd.payload.requestId,
      transferId: cmd.payload.transferId,
      paymentIntentId: cmd.payload.paymentIntentId,
      paymentId: cmd.payload.paymentId
    };

    if (cmd.payload.transferDirection === 'OUTGOING') {
      this._recordDomainEvent(
        new LedgerOutgoingTransferRejectedEvent(this._id, successPayload),
        cmd
      );
    } else {
      this._recordDomainEvent(
        new LedgerIncomingTransferRejectedEvent(this._id, successPayload),
        cmd
      );
    }
  }

  private async _processDepositCmd(
    cmd: DepositToPeerCmd | DepositToAseCmd
  ): Promise<void> {
    const assetAccount = this._getAccount(
      LedgerAccountTypes.ASSET_LIQUIDITY_ACCOUNT
    );
    let liquidityAccount: ILedgerAccount | undefined;

    if (cmd.msgName === DepositToPeerCmd.name) {
      liquidityAccount = this._getAccount(
        LedgerAccountTypes.PEER_LIQUIDITY_ACCOUNT,
        cmd.payload.peerId
      );
    } else {
      liquidityAccount = this._getAccount(
        LedgerAccountTypes.ASE_LIQUIDITY_ACCOUNT,
        cmd.payload.peerId
      );
    }

    if (!assetAccount || !liquidityAccount) {
      const failPayload: LedgerLiquidityManagementFailureEventPayload = {
        peerId: cmd.payload.peerId,
        requestId: cmd.payload.requestId,
        errorMessage: `Account(s) not found for ${cmd.msgName}`
      };
      if (cmd.msgName === WithdrawFromPeerCmd.name) {
        this._recordDomainEvent(
          new LedgerDepositToPeerFailedEvent(this._id, failPayload),
          cmd
        );
      } else {
        this._recordDomainEvent(
          new LedgerDepositToAseFailedEvent(this._id, failPayload),
          cmd
        );
      }

      this._logger.warn(`Account(s) not found for ${cmd.msgName}`);
      return;
    }

    // validate amount and convert to ledger scale
    const amountForLedger = this._toLedgerAmount(
      cmd.payload.amount,
      cmd.payload.amountScale
    );

    this._recordAndApplyStateEvent(
      new LedgerTransactionRecordedStateEvent(this._id, {
        transaction: {
          id: crypto.randomUUID(),
          originatingCommandName: cmd.msgName,
          debitedAccountId: assetAccount.id,
          creditedAccountId: liquidityAccount.id,
          amount: amountForLedger.toString(),
          amountScale: this._assetScale,
          timestamp: Date.now(),
          externalId: cmd.payload.externalId,
          isReservation: false,
          voidsReservation: false,
          peerId: cmd.payload.peerId
        }
      })
    );

    const payload: LedgerLiquidityManagementSuccessEventPayload = {
      peerId: cmd.payload.peerId,
      requestId: cmd.payload.requestId,
      externalId: cmd.payload.externalId
    };
    if (cmd.msgName === DepositToPeerCmd.name) {
      this._recordDomainEvent(
        new LedgerDepositToPeerSucceededEvent(this._id, payload),
        cmd
      );
    } else {
      this._recordDomainEvent(
        new LedgerDepositToAseSucceededEvent(this._id, payload),
        cmd
      );
    }
  }

  private async _processWithdrawCmd(
    cmd: WithdrawFromPeerCmd | WithdrawFromAseCmd
  ): Promise<void> {
    const assetAccount = this._getAccount(
      LedgerAccountTypes.ASSET_LIQUIDITY_ACCOUNT
    );
    let liquidityAccount: ILedgerAccount | undefined;

    if (cmd.msgName === WithdrawFromPeerCmd.name) {
      liquidityAccount = this._getAccount(
        LedgerAccountTypes.PEER_LIQUIDITY_ACCOUNT,
        cmd.payload.peerId
      );
    } else {
      liquidityAccount = this._getAccount(
        LedgerAccountTypes.ASE_LIQUIDITY_ACCOUNT,
        cmd.payload.peerId
      );
    }

    if (!assetAccount || !liquidityAccount) {
      const failPayload: LedgerLiquidityManagementFailureEventPayload = {
        peerId: cmd.payload.peerId,
        requestId: cmd.payload.requestId,
        errorMessage: `Account(s) not found for ${cmd.msgName}`
      };
      if (cmd.msgName === WithdrawFromPeerCmd.name) {
        this._recordDomainEvent(
          new LedgerWithdrawFromPeerFailedEvent(this._id, failPayload),
          cmd
        );
      } else {
        this._recordDomainEvent(
          new LedgerWithdrawFromAseFailedEvent(this._id, failPayload),
          cmd
        );
      }

      this._logger.warn(`Account(s) not found for ${cmd.msgName}`);
      return;
    }

    // validate amount, convert to ledger scale, and check liquidity
    const amountForLedger = this._toLedgerAmount(
      cmd.payload.amount,
      cmd.payload.amountScale
    );
    const hasLiquidity =
      liquidityAccount.creditedAmount - liquidityAccount.debitedAmount >=
      amountForLedger;

    if (!hasLiquidity) {
      const failPayload: LedgerLiquidityManagementFailureEventPayload = {
        peerId: cmd.payload.peerId,
        requestId: cmd.payload.requestId,
        errorMessage: 'Insufficient liquidity'
      };
      if (cmd.msgName === WithdrawFromPeerCmd.name) {
        this._recordDomainEvent(
          new LedgerWithdrawFromPeerFailedWithInsufficientFundsEvent(
            this._id,
            failPayload
          ),
          cmd
        );
      } else {
        this._recordDomainEvent(
          new LedgerWithdrawFromAseFailedWithInsufficientFundsEvent(
            this._id,
            failPayload
          ),
          cmd
        );
      }

      this._logger.warn(
        `Ledger ${this._id} - withdraw failed, insufficient liquidity ${cmd.msgName}`
      );
      return;
    }

    this._recordAndApplyStateEvent(
      new LedgerTransactionRecordedStateEvent(this._id, {
        transaction: {
          id: crypto.randomUUID(),
          originatingCommandName: cmd.msgName,
          debitedAccountId: liquidityAccount.id,
          creditedAccountId: assetAccount.id,
          amount: amountForLedger.toString(),
          amountScale: this._assetScale,
          timestamp: Date.now(),
          externalId: cmd.payload.externalId,
          isReservation: false,
          voidsReservation: false,
          peerId: cmd.payload.peerId
        }
      })
    );

    const payload: LedgerLiquidityManagementSuccessEventPayload = {
      peerId: cmd.payload.peerId,
      requestId: cmd.payload.requestId,
      externalId: cmd.payload.externalId
    };

    if (cmd.msgName === WithdrawFromPeerCmd.name) {
      this._recordDomainEvent(
        new LedgerWithdrawFromPeerSucceededEvent(this._id, payload),
        cmd
      );
    } else {
      this._recordDomainEvent(
        new LedgerWithdrawFromAseSucceededEvent(this._id, payload),
        cmd
      );
    }
  }

  // endregion process commands

  // region public methods

  // load the aggregate from the snapshot and events
  async load(
    snapshot: LedgerSnapshotEvent | null,
    events: LedgerStateEvent[],
    replayed: boolean = false
  ): Promise<boolean> {
    this._logger.info(
      `Ledger ${this.id} at version ${this._version} - going to load from ${snapshot ? '1' : '(no)'} snapshot and ${events.length} events - replayed: ${replayed} ...`
    );

    if (!snapshot && !events.length) {
      this._logger.warn(
        `Ledger ${this.id} - not loaded - no snapshots or events provided`
      );
      return false;
    }

    if (snapshot) {
      this._applySnapshot(snapshot);
      // the snapshot's offset can be older than its version, so the events read
      // from there can start with some it already counts
      const firstNew = events.findIndex(
        (e) => BigInt(e.aggregateVersion) > this._version
      );
      const skipped = events.slice(0, firstNew === -1 ? undefined : firstNew);
      if (skipped.length) {
        this._logger.info(
          `Ledger ${this.id} - skipping ${skipped.length} event(s) already in the snapshot: v${skipped[0].aggregateVersion} to v${skipped[skipped.length - 1].aggregateVersion}, snapshot is v${this._version}`
        );
        events = events.slice(skipped.length);
      }
    }
    if (events.length) {
      this.applyEvents(events, replayed);
    }

    let logMsg = `Ledger ${this.id} - loaded from `;
    if (snapshot && events.length) {
      logMsg += 'snapshot and events';
    } else if (!snapshot && events.length) {
      logMsg += 'events';
    } else {
      logMsg += 'snapshot';
    }
    this._logger.info(
      `${logMsg} - current version is: ${this.version}, last snapshot version: ${this.lastSnapshotVersion}, accounts count: ${this.accountsCount}, transactions count: ${this.transactionsCount}, pending transfers count: ${this._pendingTransfers.size}`
    );

    // loaded successfully if either a snapshot or events were loaded
    return true;
  }

  applyEvents(events: LedgerStateEvent[], replayed: boolean): void {
    if (events.length <= 0) return;
    // if replaying and last event is older than the current version, ignore it
    if (
      replayed &&
      this._version > BigInt(events[events.length - 1].aggregateVersion)
    ) {
      this._logger.debug(
        `Ledger ${this.id} - ignoring older events when replaying, last has version ${events[events.length - 1].aggregateVersion} and ledger is at version ${this._version}`
      );
      return;
    }

    for (const event of events) {
      this._applyEvent(event, replayed);
    }

    // confirm the version of the last event matches the current version
    if (this._version !== BigInt(events[events.length - 1].aggregateVersion)) {
      throw new Error('Version mismatch');
    }

    if (!this.verify()) {
      throw new Error('Ledger failed verification - erroneous state found');
    }

    this._logger.debug(
      `Ledger ${this.id} - applied ${events.length} event(s) - current version is: ${this.version}, last snapshot version: ${this.lastSnapshotVersion}, accounts count: ${this.accountsCount}, transactions count: ${this.transactionsCount}, pending transfers count: ${this._pendingTransfers.size} `
    );
    return;
  }

  async processCommand(ledgerCmd: LedgerCommand): Promise<void> {
    if (LedgerCommand.isCreateLedgerAccountForAssetCmd(ledgerCmd)) {
      await this._processCreateLedgerAccountForAssetCmd(ledgerCmd);
    } else if (LedgerCommand.isCreateLedgerAccountsForPeerCmd(ledgerCmd)) {
      await this._processCreateLedgerAccountsForPeerCmd(ledgerCmd);
    } else if (LedgerCommand.isReserveTransferCmd(ledgerCmd)) {
      await this._processReserveTransferCmd(ledgerCmd);
    } else if (LedgerCommand.isCheckBalanceAndReserveTransferCmd(ledgerCmd)) {
      await this._processCheckBalanceAndReserveCmd(ledgerCmd);
    } else if (LedgerCommand.isCommitTransferCmd(ledgerCmd)) {
      await this._processCommitTransferCmd(ledgerCmd);
    } else if (LedgerCommand.isRejectTransferCmd(ledgerCmd)) {
      await this._processRejectTransferCmd(ledgerCmd);
    } else if (
      LedgerCommand.isDepositToPeerCmd(ledgerCmd) ||
      LedgerCommand.isDepositToAseCmd(ledgerCmd)
    ) {
      await this._processDepositCmd(ledgerCmd);
    } else if (
      LedgerCommand.isWithdrawFromPeerCmd(ledgerCmd) ||
      LedgerCommand.isWithdrawFromAseCmd(ledgerCmd)
    ) {
      await this._processWithdrawCmd(ledgerCmd);
    } else {
      throw new Error(`unhandled command with msgName: '${ledgerCmd.msgName}'`);
    }

    //this._logger.debug(`Ledger ${this.id} - processed command: ${cmd.msgName}`);
  }

  executeSnapshot(): LedgerSnapshotEvent {
    // NOTE snapshots store the current version, as such
    // they mustn't change anything, only take a picture

    const pending = Array.from(this._pendingTransfers.values());
    const snapshot = new LedgerSnapshotEvent(
      this.id,
      this._version.toString(),
      {
        assetScale: this._assetScale,
        accounts: this._accounts.map(LedgerAccountDtoSerializer.toDTO),
        transactionCount: this._transactionCount.toString(),
        pendingTransfers: pending.filter((t) => !t.settlingAs),
        halfSettledTransfers: pending.flatMap(({ settlingAs, ...t }) =>
          settlingAs ? [{ ...t, settlingAs }] : []
        ),
        settledTransfers: this._getSettledTransfers()
      }
    );

    this._lastSnapshotVersion = this._version;
    return snapshot;
  }

  clearUncommittedEvents(): void {
    this._uncommittedStateEvents.length = 0;
  }

  clearUncommittedDomainEvents(): void {
    this._uncommittedDomainEvents.length = 0;
  }

  getAccounts(ids: string[]): ReadonlyArray<ILedgerAccount> {
    const list: ILedgerAccount[] = [];
    // not ideal but keeps the order of the ids
    ids.forEach((id) => {
      const account = this._accounts.find((a) => a.id === id);
      if (account) {
        list.push(account);
      }
    });
    return list;
  }

  printStats() {
    const header = 'LEDGER STATE ' + '-'.repeat(20);
    const footer = '-'.repeat(header.length);

    let output = `Version:               ${this._version}\n`;
    output += `Last snapshot version: ${this._lastSnapshotVersion}\n`;
    output += `Accounts:              ${this._accounts.length}\n`;
    output += `Transactions:          ${this._transactionCount}\n`;
    output += `Pending Trxs:          ${this._pendingTransfers.size}`;

    this._logger.info(`${header}\n${output}\n${footer}\n`);
  }

  verify(): boolean {
    let totalDebited = 0n;
    let totalCredited = 0n;
    this._accounts.forEach((account) => {
      totalDebited += account.debitedAmount;
      totalCredited += account.creditedAmount;
    });

    return totalDebited == totalCredited;
  }

  // DTO serialization functions

  toDTO(): ILedgerDto {
    return {
      id: this.id,
      assetScale: this.assetScale,
      version: this.version.toString()
    };
  }
  // endregion public methods
}
