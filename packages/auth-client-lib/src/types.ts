export interface IClientErrorResponse {
  error: {
    code: string;
    description: string;
  };
}

export interface SignatureRequestData {
  url: string;
  method: string;
  body?: string;
  kid: string;
  headers: Record<string, string>;
}

interface AmountInput {
  value: string;
  assetCode: string;
  assetScale: number;
}

export interface AccessLimits {
  receiver?: string;
  interval?: string;
  debitAmount?: AmountInput;
  receiveAmount?: AmountInput;
}

export interface AccessItem {
  type: string;
  actions: string[];
  identifier?: string;
  limits?: AccessLimits;
}

export interface SubjectId {
  format: string;
  id: string;
}

export interface GrantFinish {
  method: string;
  uri: string;
  nonce: string;
}

export interface GrantSpcOrigins {
  origin: string;
  frameOrigin?: string;
}

export interface BaseCreateGrantOptions {
  finish?: GrantFinish;
  spc?: GrantSpcOrigins;
  subjectIds?: SubjectId[];
  access?: AccessItem[];
  start: string[];
}

export type CreateGrantOptions =
  | (BaseCreateGrantOptions & { access: AccessItem[] })
  | (BaseCreateGrantOptions & { subjectIds: SubjectId[] });

export interface InteractionResult {
  interactRef: string;
  clientNonce: string;
  state: string;
  expiresAt: number;
}

/** Order of a page's results by creation time. */
export type PageSortOrder = 'asc' | 'desc';

export interface IPageQuery {
  /** Grants for these identifiers, empty treated as no filter. */
  identifiers?: string[];
  state?: string;
  /** Opaque cursor from a previous page's startCursor/endCursor. */
  cursor?: string;
  /** Page size, paginating forward from the cursor. Mutually exclusive with `last`. */
  first?: number;
  /** Page size, paginating backward from the cursor (requires `cursor`). */
  last?: number;
  /** Ordering by creation time. Omit to use the server default (newest first). */
  sortOrder?: PageSortOrder;
}

export interface IPageInfo {
  startCursor?: string;
  endCursor?: string;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface IPageResult<T> {
  items: T[];
  pagination: IPageInfo;
}

export interface GetGrantResult {
  id: string;
  startMethods?: string[];
  continueToken: string;
  continueId: string;
  interactionNonce: string;
  state: string;
  client: string;
  subjectIds: SubjectId[];
  accesses: AccessItem[];
  finishMethod: string;
  finishUri: string;
  finishNonce: string;
  interaction?: InteractionResult;
  lastContinuedAt: string;
  createdAt: string;
}

export interface SpcInteractionResult {
  challenge: string;
  rpId: string;
  credentialIds: string[];
  instrument: { displayName: string; icon: string };
  payeeName?: string;
  payeeOrigin: string;
  total: { currency: string; value: string };
}

/** WebAuthn assertion from SPC. All fields are base64url-encoded. */
export interface SpcAssertion {
  id: string;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
  };
}

export interface CreateGrantResult {
  id: string;
  continueId: string;
  continueToken: string;
  interactionNonce?: string;
  spc?: SpcInteractionResult;
  accessTokenValue?: string;
  accessTokenManagementId?: string;
  accessTokenExpiresIn?: number;
  access: AccessItem[];
  subjectIds: SubjectId[];
  continueWaitSeconds?: number;
}

export interface ContinueGrantResult {
  id: string;
  accessTokenValue?: string;
  accessTokenManagementId?: string;
  accessTokenExpiresIn?: number;
  access: AccessItem[];
  continueId: string;
  continueToken: string;
  continueWaitSeconds?: number;
}

export interface RevokeGrantResult {
  id: string;
}

export interface IntrospectTokenResult {
  active: boolean;
  grantId: string;
  access: AccessItem[];
  // Only set when requested, and the token is active with the requested access.
  spentAmounts?: GrantSpentAmountsResult;
}

export interface GrantSpentAmountsResult {
  grantId: string;
  totalSpentDebitAmount: bigint;
  totalSpentReceiveAmount: bigint;
  intervalSpentDebitAmount?: bigint;
  intervalSpentReceiveAmount?: bigint;
}

export interface RotateTokenResult {
  grantId: string;
  newAccessTokenValue: string;
  newAccessTokenManagementId: string;
  newAccessTokenExpiresIn: number;
  access: AccessItem[];
}

export interface RevokeTokenResult {
  id: string;
}

export interface StartInteractionResult {
  id: string;
  nonce: string;
  clientUri: string;
  clientName: string;
}

export interface HandleInteractionChoiceResult {
  success: boolean;
}

export interface FinishInteractionResult {
  id: string;
  interactNonce: string;
  clientNonce: string;
  interactRef: string;
  finishUri?: string;
}
