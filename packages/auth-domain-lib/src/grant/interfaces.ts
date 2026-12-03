import { IPage, IPageOpts } from 'common-types-lib';

import { JWK } from '@interledger/http-signature-utils';

export const AccessType = {
  INCOMING_PAYMENT: 'INCOMING_PAYMENT',
  OUTGOING_PAYMENT: 'OUTGOING_PAYMENT',
  QUOTE: 'QUOTE'
} as const;
export type AccessType = keyof typeof AccessType;

export const InteractiveAccessType: AccessType[] = [
  AccessType.OUTGOING_PAYMENT
] as const;

interface IBaseAccessLimit {
  receiver: string;
  assetCode: string;
  assetScale: number;
  interval?: string;
}

type IDebitAmountAccessLimit = IBaseAccessLimit & {
  debitAmount: bigint;
  receiveAmount?: bigint;
};

type IReceiveAmountAccessLimit = IBaseAccessLimit & {
  debitAmount?: bigint;
  receiveAmount: bigint;
};

export type IAccessLimit = IDebitAmountAccessLimit | IReceiveAmountAccessLimit;

export const AccessAction = {
  CREATE: 'CREATE',
  COMPLETE: 'COMPLETE',
  READ: 'READ',
  READ_ALL: 'READ_ALL',
  LIST: 'LIST',
  LIST_ALL: 'LIST_ALL'
} as const;
export type AccessAction = keyof typeof AccessAction;

export interface IPinWorkingKey {
  key: string;
  kvc: string;
  iv: string;
}

// Card (EMV) authorization data on an outgoing-payment access. Its presence
// marks the grant as a card authorization. On a grant request it carries the
// card data (tlvData, pinBlock, pwk). A stored grant keeps only requestId,
// plus the issuer ASE's result tlvData once it has decided.
export interface ICardAuthorization {
  requestId: string;
  tlvData?: string;
  pinBlock?: string;
  pwk?: IPinWorkingKey;
}

export interface IAccessItem {
  type: AccessType;
  limits?: IAccessLimit;
  actions: AccessAction[];
  identifier?: string;
  cardAuthorization?: ICardAuthorization;
}

export interface OutgoingPaymentAccessItem extends IAccessItem {
  type: Extract<AccessType, 'OUTGOING_PAYMENT'>;
}

export interface ISubjectId {
  format: string;
  id: string;
}

export interface ISpentAmounts {
  total: {
    debit: bigint;
    receive: bigint;
  };
  interval?: {
    start: number;
    end: number;
    total: {
      debit: bigint;
      receive: bigint;
    };
  };
}

export interface ISerializedSpentAmounts {
  total: {
    debit: string;
    receive: string;
  };
  interval?: {
    start: number;
    end: number;
    total: {
      debit: string;
      receive: string;
    };
  };
}

export const InteractionState = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED'
} as const;
export type InteractionState = keyof typeof InteractionState;
export type InteractionChoice = Exclude<InteractionState, 'PENDING'>;

export interface IGrantContinuation {
  accessToken: {
    value: string;
  };
  uri: string;
  wait: number;
}

export const IStartMethod = {
  REDIRECT: 'REDIRECT'
} as const;
export type IStartMethod = keyof typeof IStartMethod;

export const IFinishMethod = {
  REDIRECT: 'REDIRECT'
} as const;
export type IFinishMethod = keyof typeof IFinishMethod;

export interface IGrantFinishMethod {
  method: IFinishMethod;
  uri: string;
  nonce: string;
}

export interface IGrantInteractionMethod {
  start: IStartMethod[];
  finish: IGrantFinishMethod;
}

export interface IAccessRequest {
  actions: AccessAction[];
  identifier?: string;
}

export const FinalizedGrantState = {
  REVOKED: 'REVOKED',
  REJECTED: 'REJECTED'
} as const;
export type FinalizedGrantState = keyof typeof FinalizedGrantState;

export const GrantState = {
  // transitional states
  PROCESSING: 'PROCESSING',
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  ISSUED: 'ISSUED',
  // finalized states
  ...FinalizedGrantState
} as const;
export type GrantState = keyof typeof GrantState;

// Who revoked a grant: the Open Payments client through its continue handle,
// or the ASE through the Admin API.
export const GrantRevokedBy = {
  OPEN_PAYMENTS_CLIENT: 'OPEN_PAYMENTS_CLIENT',
  ADMIN: 'ADMIN'
} as const;
export type GrantRevokedBy = keyof typeof GrantRevokedBy;

export interface IInteraction {
  interactRef: string;
  state: InteractionState;
  createdAt: Date;
  expiresAt: Date;
}

export interface IGrant {
  id: string;
  createdAt: Date;
  startMethods?: IStartMethod[];
  continueToken?: string;
  continueId?: string;
  lastContinuedAt?: Date;
  state: GrantState;
  client?: string | IJsonWebKey;
  clientName?: string;
  subjectIds?: ISubjectId[];
  accesses?: IAccessItem[];
  finishNonce?: string;
  finishMethod?: IFinishMethod;
  finishUri?: string;
  interactionNonce?: string;
  interaction?: IInteraction;
  accessTokens: IAccessToken[];
  spentAmounts?: ISpentAmounts;
  // Card authorization grants only: the issuer ASE must approve or decline
  // before this time.
  cardAuthorizationDeadline?: Date;
}

export interface IAccessToken {
  value: string;
  managementId: string;
  expiresInSeconds: number;
  expiresAt: Date;
  createdAt: Date;
  revokedAt?: Date;
}

export interface IJsonWebKey {
  kty: string;
  kid: string;
  use?: string;
  alg: string;
  crv: string;
  x: string;
}

export function isJWK(obj: unknown): obj is JWK {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    typeof (obj as Record<string, unknown>).kid === 'string' &&
    (obj as Record<string, unknown>).alg === 'EdDSA' &&
    (typeof (obj as Record<string, unknown>).use === 'string' ||
      typeof (obj as Record<string, unknown>).use === 'undefined') &&
    (obj as Record<string, unknown>).kty === 'OKP' &&
    (obj as Record<string, unknown>).crv === 'Ed25519' &&
    typeof (obj as Record<string, unknown>).x === 'string'
  );
}

export interface IAccessRequest {
  actions: AccessAction[];
  identifier?: string;
}

export interface IWalletAddressService {
  getWalletAddressPublicName(url: string): Promise<string | undefined>;
  getWalletAddressKeys(url: string): Promise<IJsonWebKey[]>;
}

export interface IRotatedGrantUpdate {
  id: string;
  revokedToken: IAccessToken;
  newToken: IAccessToken;
}

export interface IContinuedGrantUpdate {
  id: string;
  state: GrantState;
  continueToken?: string;
  continueId?: string;
  lastContinuedAt?: Date;
  accessToken?: IAccessToken;
}

export interface IFinishedInteractiveGrantUpdate {
  id: string;
  state: GrantState;
}

export interface IRevokedGrantUpdate {
  id: string;
  state: GrantState;
}

// A card authorization grant after the issuer ASE's decision: issued with a
// new access token on approve, revoked along with it on decline.
export interface IDecidedCardAuthorizationGrantUpdate {
  id: string;
  state: GrantState;
  accesses: IAccessItem[];
  continueId?: string;
  continueToken?: string;
  lastContinuedAt?: Date;
  accessToken: IAccessToken;
}

export interface IUpdatedSpentAmountGrant {
  id: string;
  spentAmounts: ISpentAmounts;
}

export interface IGrantPageOpts extends IPageOpts {
  /** Grants for these identifiers, empty treated as no filter. */
  identifiers?: string[];
  state?: GrantState;
}

export interface IGrantRepository {
  storeMany(grants: IGrant[]): Promise<void>;
  storeRotatedGrants(updates: IRotatedGrantUpdate[]): Promise<void>;
  storeContinuedGrants(grants: IContinuedGrantUpdate[]): Promise<void>;
  storeFinishedInteractiveGrants(
    grants: IFinishedInteractiveGrantUpdate[]
  ): Promise<void>;
  storeRevokedGrants(grants: IRevokedGrantUpdate[]): Promise<void>;
  storeRevokedTokens(tokens: IAccessToken[]): Promise<void>;
  storeUpdatedSpentAmountGrants(
    grants: IUpdatedSpentAmountGrant[]
  ): Promise<void>;
  storeDecidedCardAuthorizationGrants(
    grants: IDecidedCardAuthorizationGrantUpdate[]
  ): Promise<void>;
  fetchById(id: string): Promise<IGrant | undefined>;
  fetchByIds(ids: string[]): Promise<IGrant[]>;
  fetchGrantsPage(opts: IGrantPageOpts): Promise<IPage<IGrant>>;
  storeInteractions(grants: IGrant[]): Promise<void>;
}
