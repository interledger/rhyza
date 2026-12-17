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

export interface IAccessItem {
  type: AccessType;
  limits?: IAccessLimit;
  actions: AccessAction[];
  identifier?: string;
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
  REDIRECT: 'REDIRECT',
  SPC: 'SPC'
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

export interface IInteraction {
  interactRef: string;
  state: InteractionState;
  createdAt: Date;
  expiresAt: Date;
}

/** Payment details offered to the client for Secure Payment Confirmation (SPC). */
export interface ISpcInteraction {
  challenge: string;
  expiresAt: Date;
  rpId: string;
  credentialIds: string[];
  instrument: {
    displayName: string;
    icon: string;
  };
  payeeName?: string;
  total: {
    currency: string;
    value: string;
  };
  payeeOrigin: string;
  frameOrigin?: string;
}

export interface ISpcOrigins {
  origin: string;
  frameOrigin?: string;
}

export interface ISpcPasskey {
  credentialId: string;
  rpId: string;
  /** COSE public key, base64url-encoded. */
  publicKey: string;
}

export interface ISpcAccount {
  displayName: string;
  assetCode: string;
  /** Active passkeys only. */
  passkeys: ISpcPasskey[];
}

/** The parts of the WebAuthn assertion that are needed to verify it. */
export interface ISpcAssertion {
  id: string;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
  };
}

export interface ISpcAccountService {
  /**
   * publicName of the wallet address that a receiver pays into. Undefined if
   * that wallet address is unknown or has no publicName.
   */
  getPayeeName(receiver: string): Promise<string | undefined>;
  getSpcAccount(walletAddressUrl: string): Promise<ISpcAccount | undefined>;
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
  spc?: ISpcInteraction;
  accessTokens: IAccessToken[];
  spentAmounts?: ISpentAmounts;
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
  /** Removes the SPC challenges of these grants, so they cannot be used again. */
  removeSpcInteractions(grantIds: string[]): Promise<void>;
  storeFinishedInteractiveGrants(
    grants: IFinishedInteractiveGrantUpdate[]
  ): Promise<void>;
  storeRevokedGrants(grants: IRevokedGrantUpdate[]): Promise<void>;
  storeRevokedTokens(tokens: IAccessToken[]): Promise<void>;
  storeUpdatedSpentAmountGrants(
    grants: IUpdatedSpentAmountGrant[]
  ): Promise<void>;
  fetchById(id: string): Promise<IGrant | undefined>;
  fetchByIds(ids: string[]): Promise<IGrant[]>;
  fetchGrantsPage(opts: IGrantPageOpts): Promise<IPage<IGrant>>;
  storeInteractions(grants: IGrant[]): Promise<void>;
}
