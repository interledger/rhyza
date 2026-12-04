import { DomainEventTopics, DomainEvent, AppErrorType } from 'common-types-lib';
import {
  GrantRevokedBy,
  GrantState,
  IAccessItem,
  IAccessLimit,
  ICardAuthorization,
  IJsonWebKey,
  ISerializedSpentAmounts,
  ISubjectId,
  InteractionChoice,
  InteractionState
} from './interfaces';

const BOUNDED_CONTEXT_NAME = 'auth';
const AGGREGATE_NAME = 'grant';

interface GrantDomainErrorPayload {
  grantId: string;
  errorName: string;
  errorType: AppErrorType;
  message: string;
}

export abstract class AuthDomainEvent extends DomainEvent {
  contextName: string = BOUNDED_CONTEXT_NAME;
  aggregateName: string = AGGREGATE_NAME;
  aggregateId: string;
  msgKey: string;
  msgTopic: string = DomainEventTopics.AuthEvents;
  isErrorEvent: boolean = false;

  protected constructor(aggId: string, requestId?: string) {
    super(aggId);
    this.aggregateId = this.msgKey = aggId;
    this.requestId = requestId;
  }

  static isGrantCreatedEvent(evt: DomainEvent): evt is GrantCreatedEvent {
    return evt.msgName === GrantCreatedEvent.name;
  }

  static isGrantCreateFailedEvent(
    evt: DomainEvent
  ): evt is GrantCreateFailedEvent {
    return evt.msgName === GrantCreateFailedEvent.name;
  }

  static isGrantContinuedEvent(evt: DomainEvent): evt is GrantContinuedEvent {
    return evt.msgName === GrantContinuedEvent.name;
  }

  static isGrantContinueFailedEvent(
    evt: DomainEvent
  ): evt is GrantContinueFailedEvent {
    return evt.msgName === GrantContinueFailedEvent.name;
  }

  static isGrantRevokedEvent(evt: DomainEvent): evt is GrantRevokedEvent {
    return evt.msgName === GrantRevokedEvent.name;
  }

  static isGrantRevokeFailedEvent(
    evt: DomainEvent
  ): evt is GrantRevokeFailedEvent {
    return evt.msgName === GrantRevokeFailedEvent.name;
  }

  static isTokenIntrospectedEvent(
    evt: DomainEvent
  ): evt is TokenIntrospectedEvent {
    return evt.msgName === TokenIntrospectedEvent.name;
  }

  static isTokenIntrospectionFailedEvent(
    evt: DomainEvent
  ): evt is TokenIntrospectionFailedEvent {
    return evt.msgName === TokenIntrospectionFailedEvent.name;
  }

  static isTokenRotatedEvent(evt: DomainEvent): evt is TokenRotatedEvent {
    return evt.msgName === TokenRotatedEvent.name;
  }

  static isTokenRotationFailedEvent(
    evt: DomainEvent
  ): evt is TokenRotationFailedEvent {
    return evt.msgName === TokenRotationFailedEvent.name;
  }

  static isTokenRevokedEvent(evt: DomainEvent): evt is TokenRevokedEvent {
    return evt.msgName === TokenRevokedEvent.name;
  }

  static isTokenRevokeFailedEvent(
    evt: DomainEvent
  ): evt is TokenRevokeFailedEvent {
    return evt.msgName === TokenRevokeFailedEvent.name;
  }

  static isGrantInteractionStartedEvent(
    evt: DomainEvent
  ): evt is GrantInteractionStartedEvent {
    return evt.msgName === GrantInteractionStartedEvent.name;
  }

  static isGrantInteractionStartFailedEvent(
    evt: DomainEvent
  ): evt is GrantInteractionStartFailedEvent {
    return evt.msgName === GrantInteractionStartFailedEvent.name;
  }

  static isGrantInteractionFinishedEvent(
    evt: DomainEvent
  ): evt is GrantInteractionFinishedEvent {
    return evt.msgName === GrantInteractionFinishedEvent.name;
  }

  static isGrantInteractionFinishFailedEvent(
    evt: DomainEvent
  ): evt is GrantInteractionFinishFailedEvent {
    return evt.msgName === GrantInteractionFinishFailedEvent.name;
  }

  static isGrantInteractionChoiceHandledEvent(
    evt: DomainEvent
  ): evt is GrantInteractionChoiceHandledEvent {
    return evt.msgName === GrantInteractionChoiceHandledEvent.name;
  }

  static isGrantInteractionChoiceFailedEvent(
    evt: DomainEvent
  ): evt is GrantInteractionChoiceFailedEvent {
    return evt.msgName === GrantInteractionChoiceFailedEvent.name;
  }

  static isOutgoingPaymentGrantLimitValidatedEvent(
    evt: DomainEvent
  ): evt is OutgoingPaymentGrantLimitValidatedEvent {
    return evt.msgName === OutgoingPaymentGrantLimitValidatedEvent.name;
  }

  static isOutgoingPaymentGrantLimitValidationFailedEvent(
    evt: DomainEvent
  ): evt is OutgoingPaymentGrantLimitValidationFailedEvent {
    return evt.msgName === OutgoingPaymentGrantLimitValidationFailedEvent.name;
  }

  static isCardAuthorizationRequestedEvent(
    evt: DomainEvent
  ): evt is CardAuthorizationRequestedEvent {
    return evt.msgName === CardAuthorizationRequestedEvent.name;
  }

  static isCardAuthorizationGrantApprovedEvent(
    evt: DomainEvent
  ): evt is CardAuthorizationGrantApprovedEvent {
    return evt.msgName === CardAuthorizationGrantApprovedEvent.name;
  }

  static isCardAuthorizationGrantDeclinedEvent(
    evt: DomainEvent
  ): evt is CardAuthorizationGrantDeclinedEvent {
    return evt.msgName === CardAuthorizationGrantDeclinedEvent.name;
  }

  static isCardAuthorizationFailedEvent(
    evt: DomainEvent
  ): evt is CardAuthorizationFailedEvent {
    return evt.msgName === CardAuthorizationFailedEvent.name;
  }

  static isCardAuthorizationDecisionFailedEvent(
    evt: DomainEvent
  ): evt is CardAuthorizationDecisionFailedEvent {
    return evt.msgName === CardAuthorizationDecisionFailedEvent.name;
  }
}

export interface GrantCreatedPayload {
  id: string;
  continueId?: string;
  continueToken?: string;
  continueWaitMs?: number;
  interactionNonce?: string;
  accessTokenValue?: string;
  accessTokenManagementId?: string;
  accessTokenExpiresInSeconds?: number;
  access?: IAccessItem[];
  subjectIds?: ISubjectId[];
}

export class GrantCreatedEvent extends AuthDomainEvent {
  payload: GrantCreatedPayload;

  constructor(payload: GrantCreatedPayload, requestId?: string) {
    super(payload.id, requestId);
    this.isErrorEvent = false;
    this.payload = payload;
  }
}

export type GrantCreateFailedPayload = GrantDomainErrorPayload;

export class GrantCreateFailedEvent extends AuthDomainEvent {
  payload: GrantCreateFailedPayload;

  constructor(payload: GrantCreateFailedPayload, requestId?: string) {
    super(payload.grantId, requestId);
    this.isErrorEvent = true;
    this.payload = payload;
  }
}

export interface GrantContinuedPayload {
  id: string;
  state: GrantState;
  accessTokenValue?: string;
  accessTokenManagementId?: string;
  accessTokenExpiresInSeconds?: number;
  access?: IAccessItem[];
  continueId?: string;
  continueToken?: string;
  continueWaitMs?: number;
}

export class GrantContinuedEvent extends AuthDomainEvent {
  payload: GrantContinuedPayload;

  constructor(payload: GrantContinuedPayload, requestId?: string) {
    super(payload.id, requestId);
    this.isErrorEvent = false;
    this.payload = payload;
  }
}

export type GrantContinueFailedPayload = GrantDomainErrorPayload;

export class GrantContinueFailedEvent extends AuthDomainEvent {
  payload: GrantContinueFailedPayload;

  constructor(payload: GrantContinueFailedPayload, requestId?: string) {
    super(payload.grantId);
    this.aggregateId = this.msgKey = payload.grantId;
    this.payload = payload;
    this.requestId = requestId;
  }
}

export interface GrantRevokedPayload {
  id: string;
  createdAt: Date;
  status: GrantState;
  revokedBy: GrantRevokedBy;
  access?: IAccessItem[];
  client?: string | IJsonWebKey;
  clientName?: string;
  subjectIds?: ISubjectId[];
  interaction?: {
    state: InteractionState;
    createdAt: Date;
  };
}

export class GrantRevokedEvent extends AuthDomainEvent {
  payload: GrantRevokedPayload;

  constructor(payload: GrantRevokedPayload, requestId: string) {
    super(payload.id, requestId);
    this.payload = payload;
  }
}

export type GrantRevokeFailedPayload = GrantDomainErrorPayload;

export class GrantRevokeFailedEvent extends AuthDomainEvent {
  payload: GrantRevokeFailedPayload;

  constructor(payload: GrantRevokeFailedPayload, requestId: string) {
    super(payload.grantId, requestId);
    this.isErrorEvent = true;
    this.payload = payload;
  }
}

export interface TokenIntrospectedPayload {
  id: string;
  value: string;
  active: boolean;
  access?: IAccessItem[];
  spentAmounts?: ISerializedSpentAmounts;
}

export class TokenIntrospectedEvent extends AuthDomainEvent {
  payload: TokenIntrospectedPayload;
  requestId: string;

  constructor(payload: TokenIntrospectedPayload, requestId: string) {
    super(payload.id);
    this.aggregateId = this.msgKey = payload.id;
    this.payload = payload;
    this.requestId = requestId;
  }
}

export interface TokenRotatedPayload {
  id: string;
  newAccessTokenValue: string;
  newAccessTokenManagementId: string;
  newAccessTokenExpiresInSeconds: number;
  access?: IAccessItem[];
}

export class TokenRotatedEvent extends AuthDomainEvent {
  payload: TokenRotatedPayload;

  constructor(payload: TokenRotatedPayload, requestId: string) {
    super(payload.id, requestId);
    this.isErrorEvent = false;
    this.payload = payload;
  }
}

export type TokenIntrospectionFailedPayload = GrantDomainErrorPayload;

export class TokenIntrospectionFailedEvent extends AuthDomainEvent {
  payload: TokenIntrospectionFailedPayload;

  constructor(payload: TokenIntrospectionFailedPayload, requestId: string) {
    super(payload.grantId, requestId);
    this.isErrorEvent = true;
    this.payload = payload;
  }
}

export type TokenRotationFailedPayload = GrantDomainErrorPayload;

export class TokenRotationFailedEvent extends AuthDomainEvent {
  payload: TokenRotationFailedPayload;

  constructor(payload: TokenRotationFailedPayload, requestId: string) {
    super(payload.grantId, requestId);
    this.isErrorEvent = true;
    this.payload = payload;
  }
}

export interface GrantInteractionStartedPayload {
  id: string;
  nonce: string;
  clientUri: string;
  clientName: string;
}

export class GrantInteractionStartedEvent extends AuthDomainEvent {
  payload: GrantInteractionStartedPayload;

  constructor(payload: GrantInteractionStartedPayload, requestId: string) {
    super(payload.id, requestId);
    this.isErrorEvent = false;
    this.payload = payload;
  }
}

export type GrantInteractionStartFailedPayload = GrantDomainErrorPayload;

export class GrantInteractionStartFailedEvent extends AuthDomainEvent {
  payload: GrantInteractionStartFailedPayload;

  constructor(payload: GrantInteractionStartFailedPayload, requestId: string) {
    super(payload.grantId, requestId);
    this.isErrorEvent = true;
    this.payload = payload;
    this.requestId = requestId;
  }
}

export interface TokenRevokedPayload {
  id: string;
}

export class TokenRevokedEvent extends AuthDomainEvent {
  payload: TokenRevokedPayload;

  constructor(payload: TokenRevokedPayload, requestId: string) {
    super(payload.id, requestId);
    this.payload = payload;
    this.requestId = requestId;
  }
}

export type TokenRevokeFailedPayload = GrantDomainErrorPayload;

export class TokenRevokeFailedEvent extends AuthDomainEvent {
  payload: TokenRevokeFailedPayload;

  constructor(payload: TokenRevokeFailedPayload, requestId: string) {
    super(payload.grantId, requestId);
    this.isErrorEvent = true;
    this.payload = payload;
  }
}

export interface GrantInteractionFinishedPayload {
  id: string;
  interactNonce: string;
  clientNonce: string;
  interactRef: string;
  clientFinishUri?: string;
}

export class GrantInteractionFinishedEvent extends AuthDomainEvent {
  payload: GrantInteractionFinishedPayload;

  constructor(payload: GrantInteractionFinishedPayload, requestId?: string) {
    super(payload.id, requestId);
    this.payload = payload;
  }
}

export type GrantInteractionFinishFailedPayload = GrantDomainErrorPayload;

export class GrantInteractionFinishFailedEvent extends AuthDomainEvent {
  payload: GrantInteractionFinishFailedPayload;
  isErrorEvent = true;

  constructor(
    payload: GrantInteractionFinishFailedPayload,
    requestId?: string
  ) {
    super(payload.grantId, requestId);
    this.aggregateId = this.msgKey = payload.grantId;
    this.payload = payload;
  }
}

export interface GrantInteractionChoiceHandledPayload {
  id: string;
  choice: InteractionChoice;
}

export class GrantInteractionChoiceHandledEvent extends AuthDomainEvent {
  payload: GrantInteractionChoiceHandledPayload;

  constructor(
    payload: GrantInteractionChoiceHandledPayload,
    requestId?: string
  ) {
    super(payload.id, requestId);
    this.isErrorEvent = false;
    this.payload = payload;
  }
}

export type GrantInteractionChoiceFailedPayload = GrantDomainErrorPayload;

export class GrantInteractionChoiceFailedEvent extends AuthDomainEvent {
  payload: GrantInteractionChoiceFailedPayload;

  constructor(
    payload: GrantInteractionChoiceFailedPayload,
    requestId?: string
  ) {
    super(payload.grantId, requestId);
    this.isErrorEvent = true;
    this.payload = payload;
  }
}

export interface OutgoingPaymentGrantLimitValidatedPayload {
  id: string;
  spentAmounts: ISerializedSpentAmounts;
}

export class OutgoingPaymentGrantLimitValidatedEvent extends AuthDomainEvent {
  payload: OutgoingPaymentGrantLimitValidatedPayload;

  constructor(
    payload: OutgoingPaymentGrantLimitValidatedPayload,
    requestId?: string
  ) {
    super(payload.id, requestId);
    this.isErrorEvent = false;
    this.payload = payload;
  }
}

export type OutgoingPaymentGrantLimitValidationFailedPayload =
  GrantDomainErrorPayload;

export class OutgoingPaymentGrantLimitValidationFailedEvent extends AuthDomainEvent {
  payload: OutgoingPaymentGrantLimitValidationFailedPayload;

  constructor(
    payload: OutgoingPaymentGrantLimitValidationFailedPayload,
    requestId?: string
  ) {
    super(payload.grantId, requestId);
    this.isErrorEvent = true;
    this.payload = payload;
  }
}

export interface RevertedGrantSpentAmountPayload {
  id: string;
  spentAmounts: ISerializedSpentAmounts;
}

export class RevertedGrantSpentAmountEvent extends AuthDomainEvent {
  payload: RevertedGrantSpentAmountPayload;

  constructor(payload: RevertedGrantSpentAmountPayload, requestId?: string) {
    super(payload.id, requestId);
    this.isErrorEvent = false;
    this.payload = payload;
  }
}

export interface RevertGrantSpentAmountFailedPayload {
  grantId: string;
  errorName: string;
  message: string;
}

export class RevertGrantSpentAmountFailedEvent extends AuthDomainEvent {
  payload: RevertGrantSpentAmountFailedPayload;

  constructor(
    payload: RevertGrantSpentAmountFailedPayload,
    requestId?: string
  ) {
    super(payload.grantId, requestId);
    this.isErrorEvent = true;
    this.payload = payload;
  }
}

export interface CardAuthorizationRequestedPayload {
  id: string;
  identifier?: string;
  client?: string | IJsonWebKey;
  limits: IAccessLimit;
  cardAuthorization: ICardAuthorization;
  cardAuthorizationDeadline: string;
}

export class CardAuthorizationRequestedEvent extends AuthDomainEvent {
  payload: CardAuthorizationRequestedPayload;

  constructor(payload: CardAuthorizationRequestedPayload, requestId?: string) {
    super(payload.id, requestId);
    this.payload = payload;
  }
}

// A card grant request that failed before the issuer ASE was asked: a bad
// HTTP message signature or an invalid card grant request. No grant is
// stored. Sent to the issuer ASE as the card_authorization.failed webhook, so
// it carries the card data needed to match the attempt (tlvData, requestId),
// but never pinBlock or pwk.
export interface CardAuthorizationFailedPayload
  extends GrantDomainErrorPayload {
  identifier?: string;
  client: string;
  cardAuthorization?: {
    requestId: string;
    tlvData?: string;
  };
}

export class CardAuthorizationFailedEvent extends AuthDomainEvent {
  payload: CardAuthorizationFailedPayload;

  constructor(payload: CardAuthorizationFailedPayload, requestId?: string) {
    super(payload.grantId, requestId);
    this.isErrorEvent = true;
    this.payload = payload;
  }
}

export type CardAuthorizationGrantDecidedPayload = GrantCreatedPayload;

export class CardAuthorizationGrantApprovedEvent extends AuthDomainEvent {
  payload: CardAuthorizationGrantDecidedPayload;

  constructor(
    payload: CardAuthorizationGrantDecidedPayload,
    requestId?: string
  ) {
    super(payload.id, requestId);
    this.payload = payload;
  }
}

export class CardAuthorizationGrantDeclinedEvent extends AuthDomainEvent {
  payload: CardAuthorizationGrantDecidedPayload;

  constructor(
    payload: CardAuthorizationGrantDecidedPayload,
    requestId?: string
  ) {
    super(payload.id, requestId);
    this.payload = payload;
  }
}

export type CardAuthorizationDecisionFailedPayload = GrantDomainErrorPayload;

// An approve or decline callback the Auth BC rejected. Only the callback's
// RPC is answered: the waiting createGrantWithCardAuthorization keeps waiting.
export class CardAuthorizationDecisionFailedEvent extends AuthDomainEvent {
  payload: CardAuthorizationDecisionFailedPayload;

  constructor(
    payload: CardAuthorizationDecisionFailedPayload,
    requestId?: string
  ) {
    super(payload.grantId, requestId);
    this.isErrorEvent = true;
    this.payload = payload;
  }
}
