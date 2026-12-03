import * as crypto from 'crypto';
import { isDeepStrictEqual } from 'util';
import { v4 as uuid } from 'uuid';
import {
  CardAuthorizationFinalizedError,
  CardAuthorizationTimeoutError,
  NotCardAuthorizationGrantError,
  ContinuationTooFastError,
  InvalidContinuationError,
  InvalidGrantError,
  InsufficientGrantError,
  InvalidGrantInputError,
  InvalidInteractionError,
  InvalidTokenRotationError,
  UnknownAccessTokenError,
  UnknownInteractionError
} from './errors';
import {
  IAccessItem,
  IFinishMethod,
  FinalizedGrantState,
  GrantState,
  IGrant,
  IInteraction,
  InteractionChoice,
  InteractionState,
  IStartMethod,
  IAccessToken,
  InteractiveAccessType,
  IJsonWebKey,
  AccessAction,
  ISubjectId,
  isJWK,
  AccessType,
  OutgoingPaymentAccessItem,
  ISpentAmounts
} from './interfaces';
import { DateTime, Interval } from 'luxon';
import { getInterval } from './utils';

export const GRANT_POLL_MS = 5_000; // 5 seconds
const INTERACTION_EXPIRY_MS = 600_000; // 10 minutes
export const DEFAULT_ACCESS_TOKEN_EXPIRY_SECONDS = 600; // 10 minutes

interface IGrantInput {
  id: string;
  startMethods?: IStartMethod[];
  continueToken?: string;
  continueId?: string;
  state: GrantState;
  interaction?: IInteraction;
  client?: string | IJsonWebKey;
  clientName?: string;
  subjectIds?: ISubjectId[];
  accesses?: IAccessItem[];
  finishMethod?: IFinishMethod;
  finishUri?: string;
  finishNonce?: string;
  interactionNonce?: string;
  lastContinuedAt?: Date;
}

export type CreateGrantInput = Omit<
  IGrantInput,
  'continueToken' | 'continueId' | 'state'
>;

type SpentAmountType = 'debit' | 'receive';

// What a card authorization decision hands back for the grant response.
export interface ICardAuthorizationDecision {
  accessToken: IAccessToken;
  continueId: string;
  continueToken: string;
}

function generateContinueToken(): string {
  return crypto.randomBytes(16).toString('hex').toUpperCase();
}

function generateAccessToken(): string {
  return crypto.randomBytes(10).toString('hex').toUpperCase();
}

function generateNonce(): string {
  return crypto.randomBytes(16).toString('hex').toUpperCase();
}

function compareAccessItems(
  inputAccessItem: IAccessItem,
  grantAccessItem: IAccessItem
): boolean {
  if (inputAccessItem.type !== grantAccessItem.type) return false;

  for (const inputAction of inputAccessItem.actions) {
    if (
      !grantAccessItem.actions.find(
        (grantAction) =>
          inputAction === grantAction ||
          (inputAction === AccessAction.READ &&
            grantAction === AccessAction.READ_ALL) ||
          (inputAction === AccessAction.LIST &&
            grantAction === AccessAction.LIST_ALL)
      )
    )
      return false;
  }

  // Identifier is only enforced when both the request and the grant set one:
  // an omitted identifier on either side means no constraint.
  if (
    inputAccessItem.identifier &&
    grantAccessItem.identifier &&
    inputAccessItem.identifier !== grantAccessItem.identifier
  )
    return false;

  if (
    inputAccessItem.limits &&
    !isDeepStrictEqual(inputAccessItem.limits, grantAccessItem.limits)
  )
    return false;
  return true;
}

export class GrantEntity implements IGrant {
  private _id: string;
  private _createdAt: Date;
  private _startMethods?: IStartMethod[];
  private _continueToken?: string;
  private _continueId?: string;
  private _lastContinuedAt?: Date;
  private _state: GrantState;
  private _client?: string | IJsonWebKey;
  private _clientName?: string;
  private _subjectIds?: ISubjectId[];
  private _accesses?: IAccessItem[];
  private _finishNonce?: string;
  private _finishMethod?: IFinishMethod;
  private _finishUri?: string;
  private _interactionNonce?: string;
  private _interaction?: IInteraction;
  // Map is indexed by the value of the access token.
  private _accessTokens: Map<string, IAccessToken> = new Map<
    string,
    IAccessToken
  >();
  // Spent amounts tracker for grants with outgoing payment accesses.
  private _spentAmounts?: ISpentAmounts;
  private _cardAuthorizationDeadline?: Date;

  private constructor(input: Omit<IGrant, 'state'> & { state?: GrantState }) {
    this._id = input.id;
    this._startMethods = input.startMethods;
    this._continueToken = input.continueToken;
    this._continueId = input.continueId;
    this._lastContinuedAt = input.lastContinuedAt;
    this._state = input.state ?? GrantState.PROCESSING;
    this._client = input.client;
    this._clientName = input.clientName;
    this._subjectIds = input.subjectIds;
    this._accesses = input.accesses;
    this._finishNonce = input.finishNonce;
    this._finishMethod = input.finishMethod;
    this._finishUri = input.finishUri;
    this._interactionNonce = input.interactionNonce;
    this._interaction = input.interaction;
    this._createdAt = input.createdAt;
    this._spentAmounts = input.spentAmounts;
    this._cardAuthorizationDeadline = input.cardAuthorizationDeadline;

    if (input.accessTokens) {
      for (const accessToken of input.accessTokens) {
        this._accessTokens.set(accessToken.value, accessToken);
      }
    }
  }

  static fromObject(obj: IGrant): GrantEntity {
    return new GrantEntity(obj);
  }

  private isGrantWithSpentAmountsInterval(): boolean {
    return !!this._spentAmounts?.interval;
  }

  // Computes the state of the grant as well as any continuation information
  // depending on the access types requested.
  static create(
    input: Omit<
      IGrant,
      | 'state'
      | 'continueToken'
      | 'continueId'
      | 'lastContinuedAt'
      | 'accessTokens'
      | 'createdAt'
    >,
    accessTokenExpirySeconds = DEFAULT_ACCESS_TOKEN_EXPIRY_SECONDS
  ): {
    entity: GrantEntity;
    accessToken?: IAccessToken;
  } {
    const createdAt = new Date();

    // Card grants are created with createCardAuthorization.
    if (input.accesses?.some((access) => access.cardAuthorization)) {
      throw new InvalidGrantInputError();
    }

    let hasOutgoingPaymentAccess = false;
    const isInteractiveGrant = input.accesses?.some((access) => {
      if (access.type === AccessType.OUTGOING_PAYMENT)
        hasOutgoingPaymentAccess = true;
      return InteractiveAccessType.includes(access.type);
    });

    if (
      isInteractiveGrant &&
      (!input.startMethods?.length || !input.clientName || isJWK(input.client))
    ) {
      throw new InvalidGrantInputError();
    }

    if (isInteractiveGrant) {
      const entity = new GrantEntity({
        ...input,
        createdAt,
        interactionNonce: generateNonce(),
        accessTokens: [],
        spentAmounts: hasOutgoingPaymentAccess
          ? {
              total: {
                debit: 0n,
                receive: 0n
              }
            }
          : undefined
      });
      entity.stateTransition(GrantState.PENDING);
      entity.issueContinueCredentials();
      return {
        entity
      };
    } else {
      const entity = new GrantEntity({
        ...input,
        createdAt,
        accessTokens: []
      });
      entity.stateTransition(GrantState.ISSUED);
      entity.issueContinueCredentials();

      const accessToken = entity.createAccessToken(accessTokenExpirySeconds);
      return { entity, accessToken };
    }
  }

  // A card authorization grant waits PENDING for the issuer ASE's decision
  // until its cardAuthorizationDeadline, with no access token, continue
  // credentials or interaction. Only the
  // requestId of the card data is kept on the access: tlvData, pinBlock and
  // pwk are not persisted.
  static createCardAuthorization(
    input: Omit<
      IGrant,
      | 'state'
      | 'continueToken'
      | 'continueId'
      | 'lastContinuedAt'
      | 'accessTokens'
      | 'createdAt'
      | 'cardAuthorizationDeadline'
    > & { cardAuthorizationDeadline: Date }
  ): GrantEntity {
    const createdAt = new Date();
    GrantEntity.validateCardGrantRequest(input);

    const deadline = input.cardAuthorizationDeadline;
    // The client has stopped waiting, so the issuer ASE is not asked.
    if (deadline.getTime() <= createdAt.getTime()) {
      throw new CardAuthorizationTimeoutError();
    }

    const entity = new GrantEntity({
      ...input,
      accesses: input.accesses?.map((access) =>
        access.cardAuthorization
          ? {
              ...access,
              cardAuthorization: {
                requestId: access.cardAuthorization.requestId
              }
            }
          : access
      ),
      createdAt,
      accessTokens: [],
      spentAmounts: { total: { debit: 0n, receive: 0n } }
    });
    entity.stateTransition(GrantState.PENDING);
    return entity;
  }

  // The issuer ASE approves the card authorization with its result tlvData.
  // The grant is issued, so the access token's expiry starts now rather than
  // when the grant was requested.
  approveCardAuthorization(
    tlvData: string,
    accessTokenExpirySeconds = DEFAULT_ACCESS_TOKEN_EXPIRY_SECONDS
  ): ICardAuthorizationDecision {
    this.recordCardAuthorizationResult(tlvData);
    this.stateTransition(GrantState.ISSUED);
    this.issueContinueCredentials();
    return {
      accessToken: this.createAccessToken(accessTokenExpirySeconds),
      continueId: this._continueId as string,
      continueToken: this._continueToken as string
    };
  }

  // The issuer ASE declines the card authorization with its result tlvData.
  // The client still gets a normal grant response, so the access token and
  // continue handle are issued, but they are revoked straight away and the
  // receiveAmount limit is set to 0. The 0 limit is Rhyza's convention for a
  // declined card authorization; the outcome itself is in the result tlvData.
  // Revoking clears the grant's continue credentials, so the ones issued here
  // are returned for the response only.
  declineCardAuthorization(
    tlvData: string,
    accessTokenExpirySeconds = DEFAULT_ACCESS_TOKEN_EXPIRY_SECONDS
  ): ICardAuthorizationDecision {
    const cardAccess = this.recordCardAuthorizationResult(tlvData);
    if (cardAccess.limits) {
      // Limit amounts are decimal strings at runtime (they arrive over gRPC
      // and are compared as BigInt(value) > limit), so 0 is set the same way.
      cardAccess.limits = {
        ...cardAccess.limits,
        receiveAmount: '0' as unknown as bigint
      };
    }
    this.issueContinueCredentials();
    const decision = {
      accessToken: this.createAccessToken(accessTokenExpirySeconds),
      continueId: this._continueId as string,
      continueToken: this._continueToken as string
    };
    this.stateTransition(GrantState.REVOKED);
    this.revokeAccessTokens();
    return decision;
  }

  // Stores the issuer ASE's result tlvData on the card access. A decision is
  // accepted once, while the grant is PENDING and before its deadline: the
  // result tlvData marks the card authorization as decided.
  private recordCardAuthorizationResult(tlvData: string): IAccessItem {
    const cardAccess = this._accesses?.find(
      (access) => access.cardAuthorization
    );
    if (!cardAccess?.cardAuthorization || !this._cardAuthorizationDeadline) {
      throw new NotCardAuthorizationGrantError();
    }
    if (
      this._state !== GrantState.PENDING ||
      cardAccess.cardAuthorization.tlvData ||
      Date.now() > this._cardAuthorizationDeadline.getTime()
    ) {
      throw new CardAuthorizationFinalizedError();
    }
    if (!tlvData) throw new InvalidGrantInputError('tlvData is required');

    cardAccess.cardAuthorization = {
      ...cardAccess.cardAuthorization,
      tlvData
    };
    return cardAccess;
  }

  // A card grant request has one outgoing-payment access carrying
  // cardAuthorization, plus optionally a quote create access for the same
  // wallet address, and no interaction.
  static validateCardGrantRequest(
    input: Pick<IGrant, 'accesses' | 'startMethods' | 'finishMethod'>
  ): void {
    const accesses = input.accesses ?? [];
    const cardAccesses = accesses.filter((access) => access.cardAuthorization);
    if (cardAccesses.length !== 1) {
      throw new InvalidGrantInputError(
        'exactly one access must carry cardAuthorization'
      );
    }

    const [cardAccess] = cardAccesses;
    const { cardAuthorization, limits } = cardAccess;
    if (cardAccess.type !== AccessType.OUTGOING_PAYMENT) {
      throw new InvalidGrantInputError(
        'cardAuthorization is only allowed on an outgoing-payment access'
      );
    }
    if (!cardAuthorization?.tlvData) {
      throw new InvalidGrantInputError('cardAuthorization.tlvData is required');
    }
    if (!cardAuthorization.requestId) {
      throw new InvalidGrantInputError(
        'cardAuthorization.requestId is required'
      );
    }
    if (cardAuthorization.pinBlock && !cardAuthorization.pwk) {
      throw new InvalidGrantInputError(
        'cardAuthorization.pwk is required with pinBlock'
      );
    }
    if (!limits?.receiver) {
      throw new InvalidGrantInputError(
        'limits.receiver is required with cardAuthorization'
      );
    }
    if (!limits.receiveAmount) {
      throw new InvalidGrantInputError(
        'limits.receiveAmount is required with cardAuthorization'
      );
    }

    const otherAccesses = accesses.filter((access) => access !== cardAccess);
    if (otherAccesses.length > 1) {
      throw new InvalidGrantInputError(
        'a card grant request allows at most one access besides the card access'
      );
    }
    for (const access of otherAccesses) {
      if (
        access.type !== AccessType.QUOTE ||
        access.actions.length !== 1 ||
        access.actions[0] !== AccessAction.CREATE
      ) {
        throw new InvalidGrantInputError(
          'the only other access allowed is a quote access with just the create action'
        );
      }
      if (access.identifier && access.identifier !== cardAccess.identifier) {
        throw new InvalidGrantInputError(
          'the quote access must be for the same wallet address as the card access'
        );
      }
    }

    if (input.startMethods?.length || input.finishMethod) {
      throw new InvalidGrantInputError(
        'a card grant request must not include interact'
      );
    }
  }

  toObject(): IGrant {
    return {
      id: this._id,
      createdAt: this._createdAt,
      interactionNonce: this._interactionNonce,
      interaction: this._interaction,
      startMethods: this._startMethods,
      continueToken: this._continueToken,
      continueId: this._continueId,
      lastContinuedAt: this._lastContinuedAt,
      state: this._state,
      client: this._client,
      clientName: this._clientName,
      subjectIds: this._subjectIds,
      accesses: this._accesses,
      finishNonce: this._finishNonce,
      finishMethod: this._finishMethod,
      finishUri: this._finishUri,
      accessTokens: Array.from(this._accessTokens.values()),
      spentAmounts: this._spentAmounts,
      cardAuthorizationDeadline: this._cardAuthorizationDeadline
    };
  }

  // Generates an interaction for the grant.
  startInteraction(): IInteraction & {
    nonce: string;
    clientUri: string;
    clientName: string;
  } {
    if (!this._startMethods || !this._interactionNonce) {
      throw new InvalidInteractionError();
    }

    if (this._state !== GrantState.PENDING) {
      throw new InvalidGrantError();
    }

    const createdAt = new Date();

    this._interaction = {
      interactRef: uuid(),
      createdAt,
      expiresAt: new Date(createdAt.getTime() + INTERACTION_EXPIRY_MS),
      state: InteractionState.PENDING
    };

    return {
      ...this._interaction,
      nonce: this._interactionNonce,
      clientUri: this._client as string,
      clientName: this._clientName as string
    };
  }

  // Updates the approval state of the interaction.
  handleInteraction(choice: InteractionChoice) {
    if (!this._interaction) {
      throw new UnknownInteractionError();
    }

    if (Date.now() > this._interaction.expiresAt.getTime()) {
      throw new InvalidInteractionError();
    }

    if (this._interaction.state !== InteractionState.PENDING) {
      throw new InvalidInteractionError();
    }

    this._interaction.state = choice;
  }

  finishInteraction(nonce: string): IGrant {
    if (!this._interaction || this._interactionNonce !== nonce) {
      throw new UnknownInteractionError();
    }

    if (this._interaction.state === InteractionState.PENDING) {
      throw new InvalidInteractionError();
    }

    if (this._interaction.state === InteractionState.APPROVED) {
      this.stateTransition(GrantState.APPROVED);
    } else {
      this.stateTransition(GrantState.REJECTED);
    }

    return this.toObject();
  }

  private static readonly STATE_TRANSITIONS: Record<
    GrantState,
    readonly GrantState[]
  > = {
    [GrantState.PROCESSING]: [
      GrantState.PENDING,
      GrantState.ISSUED,
      GrantState.REVOKED
    ],
    [GrantState.PENDING]: [
      GrantState.APPROVED,
      GrantState.ISSUED,
      GrantState.REJECTED,
      GrantState.REVOKED
    ],
    [GrantState.APPROVED]: [GrantState.ISSUED, GrantState.REVOKED],
    [GrantState.ISSUED]: [GrantState.REVOKED],
    [GrantState.REJECTED]: [],
    [GrantState.REVOKED]: []
  };

  private stateTransition(newState: GrantState): void {
    const transitions = GrantEntity.STATE_TRANSITIONS[this._state];
    if (!transitions.includes(newState)) {
      throw new InvalidGrantError(
        `Invalid state transition from ${this._state} to ${newState}`
      );
    }

    this._state = newState;

    if (newState in FinalizedGrantState) {
      this._continueToken = undefined;
      this._continueId = undefined;
    }
  }

  private issueContinueCredentials(): void {
    this._continueToken = generateContinueToken();
    this._continueId = uuid();
    this._lastContinuedAt = new Date();
  }

  private assertContinueCredentials(
    continueToken: string,
    continueId: string
  ): void {
    if (!this._continueToken || !this._continueId) {
      throw new InvalidContinuationError(
        `Current state ${this._state} is a finalized state and cannot be changed`
      );
    }

    if (
      continueToken !== this._continueToken ||
      continueId !== this._continueId
    ) {
      throw new InvalidContinuationError(
        'Invalid continue token or continue id'
      );
    }
  }

  // Continues the grant, if an interaction was required.
  continue(
    continueToken: string,
    continueId: string,
    interactRef?: string,
    accessTokenExpirySeconds = DEFAULT_ACCESS_TOKEN_EXPIRY_SECONDS
  ): IAccessToken | undefined {
    this.assertContinueCredentials(continueToken, continueId);

    if (
      this._lastContinuedAt &&
      Date.now() < this._lastContinuedAt.getTime() + GRANT_POLL_MS
    ) {
      throw new ContinuationTooFastError('Cannot continue grant too soon');
    }

    if (!interactRef) {
      if (this.finishMethod) {
        throw new InvalidGrantError(
          'Grant requires an interaction reference to continue'
        );
      }

      if (
        this._state === GrantState.PENDING ||
        this._state === GrantState.ISSUED
      ) {
        this.issueContinueCredentials();
        return;
      }

      if (this._state === GrantState.APPROVED) {
        this.stateTransition(GrantState.ISSUED);
        this.issueContinueCredentials();
        return this.createAccessToken(accessTokenExpirySeconds);
      }

      throw new InvalidGrantError(
        'Grant is not in a state that can be continued'
      );
    } else {
      if (
        !this._interaction ||
        this._interaction.state === InteractionState.PENDING ||
        this._interaction.interactRef !== interactRef
      ) {
        throw new InvalidInteractionError();
      }

      if (this._state !== GrantState.APPROVED) {
        throw new InvalidGrantError(
          'Grant is not in a state that can be continued'
        );
      }

      this.stateTransition(GrantState.ISSUED);
      this.issueContinueCredentials();
      return this.createAccessToken(accessTokenExpirySeconds);
    }
  }

  revokeAccessTokens(): IAccessToken[] {
    const revokedTokens: IAccessToken[] = [];
    const now = new Date();
    for (const accessToken of this._accessTokens.values()) {
      if (
        !accessToken.revokedAt &&
        accessToken.expiresAt.getTime() >= Date.now()
      ) {
        accessToken.revokedAt = now;
        this._accessTokens.set(accessToken.value, accessToken);
        revokedTokens.push(accessToken);
      }
    }
    return revokedTokens;
  }

  /**
   * 1. Updates the state of the grant if it was not a final state.
   * 2. Revokes any active access tokens on the grant.
   * @param continueToken - The continue token to revoke the grant.
   * @param continueId - The continue id to revoke the grant.
   * @returns The revoked access tokens which will be persisted to the db in the aggregate.
   */
  revoke(continueToken: string, continueId: string): IAccessToken[] {
    this.assertContinueCredentials(continueToken, continueId);

    this.stateTransition(GrantState.REVOKED);

    return this.revokeAccessTokens();
  }

  // Revokes a grant as invoked by an Admin-level request.
  adminRevoke(): IAccessToken[] {
    this.stateTransition(GrantState.REVOKED);
    return this.revokeAccessTokens();
  }

  // Issues a new access token for this grant.
  private createAccessToken(expiresInSeconds: number): IAccessToken {
    const createdAt = new Date();
    const newAccessToken: IAccessToken = {
      value: generateAccessToken(),
      managementId: uuid(),
      expiresInSeconds,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + expiresInSeconds * 1000)
    };
    this._accessTokens.set(newAccessToken.value, newAccessToken);
    return newAccessToken;
  }

  // Introspect an access token.
  // Returns an active boolean, and if true, the grant's access items that
  // match the requested ones (possibly empty when nothing matches).
  // Without requested accesses, all of the grant's access items are returned.
  introspectAccessToken(
    value: string,
    requestedAccesses?: IAccessItem[]
  ): { active: boolean; access?: IAccessItem[] } {
    const accessToken = this._accessTokens.get(value);
    if (
      !accessToken ||
      accessToken.revokedAt ||
      accessToken.expiresAt.getTime() < Date.now()
    ) {
      return { active: false };
    }

    if (this.state !== GrantState.ISSUED) {
      return { active: false };
    }

    if (requestedAccesses) {
      const allowedAccessItems: IAccessItem[] = [];
      for (const requestedAccessItem of requestedAccesses) {
        const allowedAccessItem = this._accesses?.find((grantAccessItem) =>
          compareAccessItems(requestedAccessItem, grantAccessItem)
        );
        if (allowedAccessItem) {
          allowedAccessItems.push(allowedAccessItem);
        }
      }

      return { active: true, access: allowedAccessItems };
    } else {
      return { active: true, access: this._accesses };
    }
  }

  revokeAccessToken(value: string, managementId: string): IAccessToken {
    const accessToken = this._accessTokens.get(value);
    if (!accessToken) {
      throw new UnknownAccessTokenError();
    }

    if (accessToken.managementId !== managementId) {
      throw new UnknownAccessTokenError();
    }

    if (!accessToken.revokedAt) {
      accessToken.revokedAt = new Date();
      this._accessTokens.set(value, accessToken);
    }

    return accessToken as IAccessToken;
  }

  rotateAccessToken(
    value: string,
    managementId: string,
    accessTokenExpirySeconds = DEFAULT_ACCESS_TOKEN_EXPIRY_SECONDS
  ): IAccessToken {
    const accessToken = this._accessTokens.get(value);
    if (!accessToken || accessToken.managementId !== managementId) {
      throw new UnknownAccessTokenError();
    }

    if (accessToken.revokedAt) {
      throw new InvalidTokenRotationError('Access token has been revoked');
    }

    if (accessToken.expiresAt.getTime() < Date.now()) {
      throw new InvalidTokenRotationError('Access token has expired');
    }

    this.revokeAccessToken(value, managementId);
    return this.createAccessToken(accessTokenExpirySeconds);
  }

  private getOutgoingPaymentAccess(): OutgoingPaymentAccessItem | undefined {
    const outgoingPaymentAccess = this.accesses?.find(
      (access) => access.type === AccessType.OUTGOING_PAYMENT
    );
    return outgoingPaymentAccess as OutgoingPaymentAccessItem;
  }

  private getGrantIntervalString(): string | undefined {
    const outgoingPaymentAccess = this.getOutgoingPaymentAccess();
    if (!outgoingPaymentAccess) return;
    return outgoingPaymentAccess.limits?.interval;
  }

  private getSpentAmountInterval(): Interval | null {
    if (!this.isGrantWithSpentAmountsInterval()) return null;
    return Interval.fromDateTimes(
      new Date(this._spentAmounts!.interval!.start),
      new Date(this._spentAmounts!.interval!.end)
    );
  }

  // Resolves the repetition of the grant's configured interval that contains
  // asOfDate: the stored interval if it still applies, otherwise a fresh
  // zeroed one. Returns undefined if the grant has no configured interval, or
  // if no repetition of it contains asOfDate.
  private resolveCurrentInterval(
    asOfDate: Date
  ): ISpentAmounts['interval'] | undefined {
    const intervalString = this.getGrantIntervalString();
    if (!intervalString) return undefined;

    const asOfDateTime = DateTime.fromJSDate(asOfDate);

    if (this.getSpentAmountInterval()?.contains(asOfDateTime)) {
      return this._spentAmounts!.interval;
    }

    const interval = getInterval(intervalString, asOfDate);
    if (!interval?.start || !interval.end || !interval.contains(asOfDateTime)) {
      return undefined;
    }

    return {
      start: interval.start.toMillis(),
      end: interval.end.toMillis(),
      total: {
        debit: 0n,
        receive: 0n
      }
    };
  }

  getOrUpdateCurrentInterval(createdAt: Date): void {
    if (!this._spentAmounts) return;
    if (!this.getGrantIntervalString()) return;

    const interval = this.resolveCurrentInterval(createdAt);
    if (!interval) throw new InvalidGrantError();

    this._spentAmounts.interval = interval;
  }

  getCurrentSpentAmounts(
    asOfDate: Date = new Date()
  ): ISpentAmounts | undefined {
    if (!this._spentAmounts) return undefined;

    const total = {
      debit: this._spentAmounts.total.debit,
      receive: this._spentAmounts.total.receive
    };

    const interval = this.resolveCurrentInterval(asOfDate);

    if (!interval) return { total };

    return {
      total,
      interval: {
        start: interval.start,
        end: interval.end,
        total: {
          debit: interval.total.debit,
          receive: interval.total.receive
        }
      }
    };
  }

  private validateAmountValue(value: string): void {
    let parsed: bigint;
    try {
      parsed = BigInt(value);
    } catch {
      throw new InvalidGrantInputError();
    }
    if (parsed <= 0n) throw new InvalidGrantInputError();
  }

  private validateSpentAmount(
    amountType: SpentAmountType,
    value: string,
    createdAt: Date,
    amountLimit?: bigint
  ): boolean {
    if (!this._spentAmounts) throw new InvalidGrantError();
    if (amountLimit === undefined) return true; // Avoid falsy 0n case

    this.getOrUpdateCurrentInterval(createdAt);

    if (
      !this.getGrantIntervalString() &&
      this._spentAmounts.total[amountType] + BigInt(value) > amountLimit
    ) {
      // Throw if the amount will exceed the grant spend limit and there is no interval.
      throw new InsufficientGrantError();
    }

    if (
      this.exceedsCurrentIntervalLimit(
        amountType,
        value,
        amountLimit,
        createdAt
      )
    ) {
      // Throw if the amount will exceed the grant spend limit within the interval.
      throw new InsufficientGrantError();
    }

    return true;
  }

  // Determines if an outgoing payment was created in the current interval, if the grant has one,
  // and if its desired spend amount will exceed the spend limit in that interval.
  private exceedsCurrentIntervalLimit(
    amountType: SpentAmountType,
    value: string,
    amountLimit: bigint,
    createdAt: Date
  ): boolean {
    return !!(
      this._spentAmounts?.interval &&
      this.getSpentAmountInterval()?.contains(DateTime.fromJSDate(createdAt)) &&
      this._spentAmounts.interval.total[amountType] + BigInt(value) >
        amountLimit
    );
  }

  private updateSpentAmount(
    amountType: 'debit' | 'receive',
    value: string,
    createdAt: string
  ): void {
    if (!this._spentAmounts) {
      throw new InvalidGrantError();
    }
    this._spentAmounts.total[amountType] += BigInt(value);

    const interval = this.getSpentAmountInterval();
    if (interval?.contains(DateTime.fromJSDate(new Date(createdAt)))) {
      // We expect that either the interval has been initialized by this.getOrUpdateCurrentInterval()
      // in this method's caller before this.
      this._spentAmounts.interval!.total[amountType] += BigInt(value);
    } else if (this.getGrantIntervalString()) {
      const interval = getInterval(
        this.getGrantIntervalString() as string,
        new Date(createdAt)
      );
      const total =
        amountType === 'debit'
          ? { debit: BigInt(value), receive: 0n }
          : { receive: BigInt(value), debit: 0n };
      this._spentAmounts.interval = {
        total,
        start: ((interval as Interval).start as DateTime).toMillis() as number,
        end: ((interval as Interval).end as DateTime).toMillis() as number
      };
    }
  }

  validateAndUpdateSpentAmounts(input: {
    receiveAmountValue?: string;
    debitAmountValue?: string;
    createdAt: string;
  }): ISpentAmounts {
    const outgoingPaymentAccessItem = this.getOutgoingPaymentAccess();
    if (
      !outgoingPaymentAccessItem ||
      !this._spentAmounts ||
      this._state !== GrantState.ISSUED
    )
      throw new InvalidGrantError();

    const { receiveAmountValue, debitAmountValue, createdAt } = input;

    if (debitAmountValue) this.validateAmountValue(debitAmountValue);
    if (receiveAmountValue) this.validateAmountValue(receiveAmountValue);

    const { limits } = outgoingPaymentAccessItem;

    if (debitAmountValue && limits) {
      this.validateSpentAmount(
        'debit',
        debitAmountValue,
        new Date(createdAt),
        limits.debitAmount
      );
    }

    if (receiveAmountValue && limits) {
      this.validateSpentAmount(
        'receive',
        receiveAmountValue,
        new Date(createdAt),
        limits.receiveAmount
      );
    }

    if (debitAmountValue) {
      if (!limits) this._spentAmounts.total.debit += BigInt(debitAmountValue);
      else this.updateSpentAmount('debit', debitAmountValue, createdAt);
    }

    if (receiveAmountValue) {
      if (!limits)
        this._spentAmounts.total.receive += BigInt(receiveAmountValue);
      else this.updateSpentAmount('receive', receiveAmountValue, createdAt);
    }

    return this._spentAmounts;
  }

  revertSpentAmounts(input: {
    receiveAmountValue?: string;
    debitAmountValue?: string;
    createdAt: string;
  }): ISpentAmounts | void {
    if (!this._spentAmounts) return;

    const subtractWithFloorZero = (current: bigint, value: string): bigint => {
      const subtrahend = BigInt(value);
      return current > subtrahend ? current - subtrahend : 0n;
    };

    if (input.receiveAmountValue) {
      this._spentAmounts.total.receive = subtractWithFloorZero(
        this._spentAmounts.total.receive,
        input.receiveAmountValue
      );

      if (
        this.isGrantWithSpentAmountsInterval() &&
        this.getSpentAmountInterval()?.contains(
          DateTime.fromJSDate(new Date(input.createdAt))
        )
      ) {
        this._spentAmounts.interval!.total.receive = subtractWithFloorZero(
          this._spentAmounts.interval!.total.receive,
          input.receiveAmountValue
        );
      }
    }

    if (input.debitAmountValue) {
      this._spentAmounts.total.debit = subtractWithFloorZero(
        this._spentAmounts.total.debit,
        input.debitAmountValue
      );

      if (
        this.isGrantWithSpentAmountsInterval() &&
        this.getSpentAmountInterval()?.contains(
          DateTime.fromJSDate(new Date(input.createdAt))
        )
      ) {
        this._spentAmounts.interval!.total.debit = subtractWithFloorZero(
          this._spentAmounts.interval!.total.debit,
          input.debitAmountValue
        );
      }
    }

    return this._spentAmounts;
  }

  get id(): string {
    return this._id;
  }

  get createdAt(): Date {
    return this._createdAt;
  }

  get startMethods(): IStartMethod[] | undefined {
    return this._startMethods;
  }

  get continueToken(): string | undefined {
    return this._continueToken;
  }

  get continueId(): string | undefined {
    return this._continueId;
  }

  get lastContinuedAt(): Date | undefined {
    return this._lastContinuedAt;
  }

  get state(): GrantState {
    return this._state;
  }

  get client(): string | IJsonWebKey | undefined {
    return this._client;
  }

  get clientName(): string | undefined {
    return this._clientName;
  }

  get subjectIds(): ISubjectId[] | undefined {
    return this._subjectIds;
  }

  get accesses(): IAccessItem[] | undefined {
    return this._accesses;
  }

  get finishMethod(): IFinishMethod | undefined {
    return this._finishMethod;
  }

  get finishNonce(): string | undefined {
    return this._finishNonce;
  }

  get finishUri(): string | undefined {
    return this._finishUri;
  }

  get interactionNonce(): string | undefined {
    return this._interactionNonce;
  }

  get interaction(): IInteraction | undefined {
    return this._interaction;
  }

  get accessTokens(): IAccessToken[] {
    return Array.from(this._accessTokens.values());
  }

  get spentAmounts(): ISpentAmounts | undefined {
    return this._spentAmounts;
  }

  get cardAuthorizationDeadline(): Date | undefined {
    return this._cardAuthorizationDeadline;
  }
}
