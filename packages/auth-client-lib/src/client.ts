import * as grpc from '@grpc/grpc-js';
import { ServiceError } from '@grpc/grpc-js';
import {
  RhyzaAuthClient,
  GrantRequest as PbGrantRequest,
  Grant as PbGrant,
  GetGrantRequest as PbGetGrantRequest,
  GetGrantsPageRequest as PbGetGrantsPageRequest,
  SortOrder as PbSortOrder,
  AccessLimits as PbAccessLimits,
  Interaction as PbInteraction,
  GrantRequestFinish as PbGrantRequestFinish,
  SignatureData as PbSignatureData,
  RevokeGrantResponse as PbRevokeGrantResponse,
  ContinueGrantResponse as PbContinueGrantResponse,
  RotateTokenResponse as PbRotateTokenResponse,
  RevokeTokenResponse as PbRevokeTokenResponse,
  CreateGrantResponse as PbCreateGrantResponse,
  StartInteractionResponse as PbStartInteractionResponse,
  StartInteractionRequest as PbStartInteractionRequest,
  HandleInteractionChoiceResponse as PbHandleInteractionChoiceResponse,
  AcceptInteractionRequest as PbAcceptInteractionRequest,
  RejectInteractionRequest as PbRejectInteractionRequest,
  FinishInteractionRequest as PbFinishInteractionRequest,
  FinishInteractionResponse as PbFinishInteractionResponse,
  ContinueGrantRequest as PbContinueGrantRequest,
  RevokeGrantRequest as PbRevokeGrantRequest,
  AdminRevokeGrantRequest as PbAdminRevokeGrantRequest,
  IntrospectTokenResponse as PbIntrospectTokenResponse,
  IntrospectTokenRequest as PbIntrospectTokenRequest,
  RotateTokenRequest as PbRotateTokenRequest,
  RevokeTokenRequest as PbRevokeTokenRequest,
  AccessItem as PbAccessItem,
  CardAuthorizationDecisionRequest as PbCardAuthorizationDecisionRequest,
  CardAuthorizationDecisionResponse as PbCardAuthorizationDecisionResponse,
  CardAuthorization as PbCardAuthorization,
  PinWorkingKey as PbPinWorkingKey,
  SubjectId as PbSubjectId,
  ValidateOutgoingPaymentGrantLimitRequest as PbValidateOutgoingPaymentGrantLimitRequest,
  GrantSpentAmounts as PbGrantSpentAmounts
} from 'auth-public-types-lib';
import {
  AccessItem,
  AccessLimits,
  CardAuthorization,
  CardAuthorizationDecisionResult,
  ContinueGrantResult,
  CreateGrantOptions,
  CreateGrantResult,
  FinishInteractionResult,
  GetGrantResult,
  GrantFinish,
  GrantSpentAmountsResult,
  HandleInteractionChoiceResult,
  InteractionResult,
  IntrospectTokenResult,
  RevokeGrantResult,
  RevokeTokenResult,
  RotateTokenResult,
  SignatureRequestData,
  StartInteractionResult,
  SubjectId,
  IPageResult,
  IPageQuery
} from './types';
import { clientErrorFromGrpcError } from './errors';

export class AuthClient {
  private readonly _serverUrl: string;
  private readonly _grpcConnectTimeOutMs: number;
  private readonly _grpcClient: RhyzaAuthClient;

  constructor(serverUrl: string, grpcConnectTimeOutMs: number = 5_000) {
    this._serverUrl = serverUrl;
    this._grpcConnectTimeOutMs = grpcConnectTimeOutMs;

    this._grpcClient = new RhyzaAuthClient(
      this._serverUrl,
      grpc.credentials.createInsecure(),
      {
        'grpc.max_receive_message_length': 100 * 1024 * 1024,
        'grpc.max_send_message_length': 100 * 1024 * 1024,
        'grpc.keepalive_time_ms': 10000,
        'grpc.keepalive_timeout_ms': 5000,
        'grpc.keepalive_permit_without_calls': 1
      }
    );
  }

  async init(): Promise<void> {
    return new Promise((resolve, reject) => {
      const deadline: grpc.Deadline = Date.now() + this._grpcConnectTimeOutMs;
      this._grpcClient.waitForReady(deadline, (error?: Error) => {
        if (error) return reject(error);
        return resolve();
      });
    });
  }

  async disconnect(): Promise<void> {
    this._grpcClient.close();
    return Promise.resolve();
  }

  getGrant(id: string): Promise<GetGrantResult | null> {
    const request = new PbGetGrantRequest();
    request.setId(id);

    return new Promise((resolve, reject) => {
      this._grpcClient.getGrant(
        request,
        (error: ServiceError | null, response: PbGrant) => {
          if (error) {
            if (error.code === grpc.status.NOT_FOUND) {
              return resolve(null);
            }
            return reject(clientErrorFromGrpcError(error));
          } else {
            resolve(fromPbGrant(response));
          }
        }
      );
    });
  }

  getGrantsPage(query: IPageQuery = {}): Promise<IPageResult<GetGrantResult>> {
    const { cursor, limit, backwards, sortOrder } = pageArgs(query);

    const request = new PbGetGrantsPageRequest();
    if (query.identifiers?.length)
      request.setIdentifiersList(query.identifiers);
    if (query.state) request.setState(query.state);
    if (cursor) request.setCursor(cursor);
    request.setLimit(limit);
    request.setBackwards(backwards);
    request.setSortOrder(sortOrder);

    return new Promise((resolve, reject) => {
      this._grpcClient.getGrantsPage(request, (error, response) => {
        if (error) {
          reject(clientErrorFromGrpcError(error));
          return;
        }

        resolve({
          items: response.getGrantsList().map(fromPbGrant),
          pagination: {
            startCursor: response.getStartCursor() || undefined,
            endCursor: response.getEndCursor() || undefined,
            hasNextPage: response.getHasNextPage(),
            hasPreviousPage: response.getHasPreviousPage()
          }
        });
      });
    });
  }

  createGrant(
    client: string,
    signatureData: SignatureRequestData,
    options: CreateGrantOptions
  ): Promise<CreateGrantResult> {
    const request = this.toPbGrantRequest(client, signatureData, options);

    return new Promise((resolve, reject) => {
      this._grpcClient.createGrant(
        request,
        (error: ServiceError | null, response: PbCreateGrantResponse) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve(fromPbCreateGrantResponse(response));
          }
        }
      );
    });
  }

  // Resolves once the issuer ASE approves or declines the card authorization.
  // Rejects with AuthClientCardAuthorizationTimeoutError if it doesn't decide
  // in time.
  createGrantWithCardAuthorization(
    client: string,
    signatureData: SignatureRequestData,
    options: CreateGrantOptions
  ): Promise<CreateGrantResult> {
    const request = this.toPbGrantRequest(client, signatureData, options);

    return new Promise((resolve, reject) => {
      this._grpcClient.createGrantWithCardAuthorization(
        request,
        (error: ServiceError | null, response: PbCreateGrantResponse) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve(fromPbCreateGrantResponse(response));
          }
        }
      );
    });
  }

  private toPbGrantRequest(
    client: string,
    signatureData: SignatureRequestData,
    options: CreateGrantOptions
  ): PbGrantRequest {
    const request = new PbGrantRequest();
    request.setStartList(options.start);

    if (options.access) {
      request.setAccessList(options.access.map(toPbAccessItem));
    }
    request.setClient(client);
    if (options.subjectIds) {
      request.setSubjectIdsList(options.subjectIds.map(toPbSubjectId));
    }
    if (options.finish) {
      request.setFinish(toPbGrantRequestFinish(options.finish));
    }

    request.setSignatureData(this.toSignatureData(signatureData));
    return request;
  }

  continueGrant(
    id: string,
    signatureData: SignatureRequestData,
    continueId: string,
    continueToken: string,
    interactRef?: string
  ): Promise<ContinueGrantResult> {
    const request = new PbContinueGrantRequest();
    request.setId(id);
    request.setContinueId(continueId);
    request.setContinueToken(continueToken);
    if (interactRef) request.setInteractRef(interactRef);
    request.setSignatureData(this.toSignatureData(signatureData));

    return new Promise((resolve, reject) => {
      this._grpcClient.continueGrant(
        request,
        (error: ServiceError | null, response: PbContinueGrantResponse) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve(fromPbContinueGrantResponse(response));
          }
        }
      );
    });
  }

  private toSignatureData(
    signatureData: SignatureRequestData
  ): PbSignatureData {
    const msg = new PbSignatureData();
    msg.setUrl(signatureData.url);
    msg.setMethod(signatureData.method);
    if (signatureData.body !== undefined) msg.setBody(signatureData.body);
    msg.setKid(signatureData.kid);
    msg.setHeaders(JSON.stringify(signatureData.headers));
    return msg;
  }

  revokeGrant(
    id: string,
    signatureData: SignatureRequestData,
    continueId: string,
    continueToken: string
  ): Promise<RevokeGrantResult> {
    const request = new PbRevokeGrantRequest();
    request.setId(id);
    request.setContinueId(continueId);
    request.setContinueToken(continueToken);
    request.setSignatureData(this.toSignatureData(signatureData));

    return new Promise((resolve, reject) => {
      this._grpcClient.revokeGrant(
        request,
        (error: ServiceError | null, response: PbRevokeGrantResponse) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve({ id: response.getId() });
          }
        }
      );
    });
  }

  adminRevokeGrant(id: string): Promise<RevokeGrantResult> {
    const request = new PbAdminRevokeGrantRequest();
    request.setId(id);

    return new Promise((resolve, reject) => {
      this._grpcClient.adminRevokeGrant(
        request,
        (error: ServiceError | null, response: PbRevokeGrantResponse) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve({ id: response.getId() });
          }
        }
      );
    });
  }

  // The issuer ASE's decision on a card authorization grant, with its result
  // tlvData. Resolves once the Auth BC has recorded it.
  approveCardAuthorization(
    id: string,
    tlvData: string
  ): Promise<CardAuthorizationDecisionResult> {
    return this.decideCardAuthorization('approve', id, tlvData);
  }

  declineCardAuthorization(
    id: string,
    tlvData: string
  ): Promise<CardAuthorizationDecisionResult> {
    return this.decideCardAuthorization('decline', id, tlvData);
  }

  private decideCardAuthorization(
    decision: 'approve' | 'decline',
    id: string,
    tlvData: string
  ): Promise<CardAuthorizationDecisionResult> {
    const request = new PbCardAuthorizationDecisionRequest();
    request.setId(id);
    request.setTlvData(tlvData);

    const callback =
      (
        resolve: (result: CardAuthorizationDecisionResult) => void,
        reject: (error: unknown) => void
      ) =>
      (
        error: ServiceError | null,
        response: PbCardAuthorizationDecisionResponse
      ) => {
        if (error) {
          reject(clientErrorFromGrpcError(error));
        } else {
          resolve({ id: response.getId() });
        }
      };

    return new Promise((resolve, reject) => {
      if (decision === 'approve') {
        this._grpcClient.approveCardAuthorization(
          request,
          callback(resolve, reject)
        );
      } else {
        this._grpcClient.declineCardAuthorization(
          request,
          callback(resolve, reject)
        );
      }
    });
  }

  // With `returnSpentAmounts`, an active token with the requested access also
  // returns the grant's spent amounts. Interval amounts are for the interval
  // containing the time of introspection.
  introspectToken(
    id: string,
    signatureData: SignatureRequestData,
    tokenValue: string,
    access: AccessItem[],
    options: { returnSpentAmounts?: boolean } = {}
  ): Promise<IntrospectTokenResult> {
    const request = new PbIntrospectTokenRequest();
    request.setId(id);
    request.setTokenValue(tokenValue);
    request.setAccessList(access.map(toPbAccessItem));
    request.setSignatureData(this.toSignatureData(signatureData));
    request.setReturnSpentAmounts(options.returnSpentAmounts ?? false);

    return new Promise((resolve, reject) => {
      this._grpcClient.introspectToken(
        request,
        (error: ServiceError | null, response: PbIntrospectTokenResponse) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve(fromPbIntrospectTokenResponse(response));
          }
        }
      );
    });
  }

  validateOutgoingPaymentGrantLimit(
    id: string,
    debitAmount: bigint,
    receiveAmount: bigint,
    createdAt: string
  ): Promise<GrantSpentAmountsResult> {
    const request = new PbValidateOutgoingPaymentGrantLimitRequest();
    request.setId(id);
    request.setDebitAmountValue(String(debitAmount));
    request.setReceiveAmountValue(String(receiveAmount));
    request.setCreatedAt(createdAt);

    return new Promise((resolve, reject) => {
      this._grpcClient.validateOutgoingPaymentGrantLimit(
        request,
        (error: ServiceError | null, response: PbGrantSpentAmounts) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve(fromPbGrantSpentAmounts(response));
          }
        }
      );
    });
  }

  rotateToken(
    id: string,
    signatureData: SignatureRequestData,
    tokenValue: string,
    managementId: string
  ): Promise<RotateTokenResult> {
    const request = new PbRotateTokenRequest();
    request.setId(id);
    request.setTokenValue(tokenValue);
    request.setManagementId(managementId);
    request.setSignatureData(this.toSignatureData(signatureData));

    return new Promise((resolve, reject) => {
      this._grpcClient.rotateToken(
        request,
        (error: ServiceError | null, response: PbRotateTokenResponse) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve(fromPbRotateTokenResponse(response));
          }
        }
      );
    });
  }

  revokeToken(
    id: string,
    signatureData: SignatureRequestData,
    tokenValue: string,
    managementId: string
  ): Promise<RevokeTokenResult> {
    const request = new PbRevokeTokenRequest();
    request.setId(id);
    request.setTokenValue(tokenValue);
    request.setManagementId(managementId);
    request.setSignatureData(this.toSignatureData(signatureData));

    return new Promise((resolve, reject) => {
      this._grpcClient.revokeToken(
        request,
        (error: ServiceError | null, response: PbRevokeTokenResponse) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve({ id: response.getId() });
          }
        }
      );
    });
  }

  startInteraction(id: string): Promise<StartInteractionResult> {
    const request = new PbStartInteractionRequest();
    request.setId(id);

    return new Promise((resolve, reject) => {
      this._grpcClient.startInteraction(
        request,
        (error: ServiceError | null, response: PbStartInteractionResponse) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve(fromPbStartInteractionResponse(response));
          }
        }
      );
    });
  }

  finishInteraction(
    id: string,
    nonce: string
  ): Promise<FinishInteractionResult> {
    const request = new PbFinishInteractionRequest();
    request.setId(id);
    request.setNonce(nonce);

    return new Promise((resolve, reject) => {
      this._grpcClient.finishInteraction(
        request,
        (error: ServiceError | null, response: PbFinishInteractionResponse) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve({
              id: response.getId(),
              interactNonce: response.getInteractNonce(),
              clientNonce: response.getClientNonce(),
              interactRef: response.getInteractRef(),
              finishUri: response.getFinishUri() || undefined
            });
          }
        }
      );
    });
  }

  acceptInteraction(id: string): Promise<HandleInteractionChoiceResult> {
    const request = new PbAcceptInteractionRequest();
    request.setId(id);

    return new Promise((resolve, reject) => {
      this._grpcClient.acceptInteraction(
        request,
        (
          error: ServiceError | null,
          response: PbHandleInteractionChoiceResponse
        ) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve({ success: response.getSuccess() });
          }
        }
      );
    });
  }

  rejectInteraction(id: string): Promise<HandleInteractionChoiceResult> {
    const request = new PbRejectInteractionRequest();
    request.setId(id);

    return new Promise((resolve, reject) => {
      this._grpcClient.rejectInteraction(
        request,
        (
          error: ServiceError | null,
          response: PbHandleInteractionChoiceResponse
        ) => {
          if (error) {
            reject(clientErrorFromGrpcError(error));
          } else {
            resolve({ success: response.getSuccess() });
          }
        }
      );
    });
  }
}

function toPbAccessLimits(input: AccessLimits): PbAccessLimits {
  const accessLimits = new PbAccessLimits();
  if (input.receiver) {
    accessLimits.setReceiver(input.receiver);
  }
  if (input.interval) {
    accessLimits.setInterval(input.interval);
  }

  if (input.debitAmount) {
    accessLimits.setDebitAmountValue(input.debitAmount.value);
    accessLimits.setAssetCode(input.debitAmount.assetCode);
    accessLimits.setAssetScale(input.debitAmount.assetScale);
  } else if (input.receiveAmount) {
    accessLimits.setReceiveAmountValue(input.receiveAmount.value);
    accessLimits.setAssetCode(input.receiveAmount.assetCode);
    accessLimits.setAssetScale(input.receiveAmount.assetScale);
  }

  return accessLimits;
}

function fromPbAccessLimits(
  accessLimits?: PbAccessLimits
): AccessLimits | undefined {
  if (!accessLimits) {
    return undefined;
  }

  const limits: AccessLimits = {};
  if (accessLimits.getReceiver()) {
    limits.receiver = accessLimits.getReceiver();
  }
  if (accessLimits.getInterval()) {
    limits.interval = accessLimits.getInterval();
  }

  if (accessLimits.getDebitAmountValue()) {
    limits.debitAmount = {
      value: accessLimits.getDebitAmountValue(),
      assetCode: accessLimits.getAssetCode(),
      assetScale: accessLimits.getAssetScale()
    };
  } else if (accessLimits.getReceiveAmountValue()) {
    limits.receiveAmount = {
      value: accessLimits.getReceiveAmountValue(),
      assetCode: accessLimits.getAssetCode(),
      assetScale: accessLimits.getAssetScale()
    };
  }

  return limits;
}

function toPbCardAuthorization(input: CardAuthorization): PbCardAuthorization {
  const cardAuthorization = new PbCardAuthorization();
  cardAuthorization.setTlvData(input.tlvData);
  cardAuthorization.setRequestId(input.requestId);
  if (input.pinBlock) {
    cardAuthorization.setPinBlock(input.pinBlock);
  }
  if (input.pwk) {
    const pwk = new PbPinWorkingKey();
    pwk.setKey(input.pwk.key);
    pwk.setKvc(input.pwk.kvc);
    pwk.setIv(input.pwk.iv);
    cardAuthorization.setPwk(pwk);
  }
  return cardAuthorization;
}

function fromPbCardAuthorization(
  cardAuthorization: PbCardAuthorization
): CardAuthorization {
  const result: CardAuthorization = {
    tlvData: cardAuthorization.getTlvData(),
    requestId: cardAuthorization.getRequestId()
  };
  const pinBlock = cardAuthorization.getPinBlock();
  if (pinBlock) {
    result.pinBlock = pinBlock;
  }
  const pwk = cardAuthorization.getPwk();
  if (pwk) {
    result.pwk = { key: pwk.getKey(), kvc: pwk.getKvc(), iv: pwk.getIv() };
  }
  return result;
}

function toPbAccessItem(input: AccessItem): PbAccessItem {
  const accessItem = new PbAccessItem();
  accessItem.setType(input.type);
  accessItem.setActionsList(input.actions);
  if (input.identifier) {
    accessItem.setIdentifier(input.identifier);
  }
  if (input.limits) {
    accessItem.setLimits(toPbAccessLimits(input.limits));
  }
  if (input.cardAuthorization) {
    accessItem.setCardAuthorization(
      toPbCardAuthorization(input.cardAuthorization)
    );
  }
  return accessItem;
}

function fromPbAccessItem(accessItem: PbAccessItem): AccessItem {
  const item: AccessItem = {
    type: accessItem.getType(),
    actions: accessItem.getActionsList()
  };

  const identifier = accessItem.getIdentifier();
  if (identifier) {
    item.identifier = identifier;
  }

  const limits = fromPbAccessLimits(accessItem.getLimits());
  if (limits) {
    item.limits = limits;
  }

  const cardAuthorization = accessItem.getCardAuthorization();
  if (cardAuthorization) {
    item.cardAuthorization = fromPbCardAuthorization(cardAuthorization);
  }

  return item;
}

function toPbSubjectId(input: SubjectId): PbSubjectId {
  const subjectId = new PbSubjectId();
  subjectId.setFormat(input.format);
  subjectId.setId(input.id);
  return subjectId;
}

function fromPbSubjectId(subjectId: PbSubjectId): SubjectId {
  return { id: subjectId.getId(), format: subjectId.getFormat() };
}

function toPbGrantRequestFinish(input: GrantFinish): PbGrantRequestFinish {
  const finish = new PbGrantRequestFinish();
  finish.setFinish(input.method);
  finish.setUri(input.uri);
  finish.setNonce(input.nonce);
  return finish;
}

function fromPbInteraction(
  interaction?: PbInteraction
): InteractionResult | undefined {
  if (!interaction) {
    return undefined;
  }
  return {
    interactRef: interaction.getInteractRef(),
    clientNonce: interaction.getClientNonce(),
    state: interaction.getState(),
    expiresAt: interaction.getExpiresAt()
  };
}

function pageArgs(query: IPageQuery): {
  cursor?: string;
  limit: number;
  backwards: boolean;
  sortOrder: PbSortOrder;
} {
  const { cursor, first, last, sortOrder } = query;

  if (sortOrder != null && sortOrder !== 'asc' && sortOrder !== 'desc') {
    throw new Error("'sortOrder' must be 'asc' or 'desc'");
  }
  if (first != null && last != null) {
    throw new Error("Cannot provide both 'first' and 'last'");
  }
  if (last != null && cursor == null) {
    throw new Error("'last' requires 'cursor'");
  }
  for (const [name, value] of [
    ['first', first],
    ['last', last]
  ] as const) {
    if (value != null && (!Number.isInteger(value) || value < 1)) {
      throw new Error(`'${name}' must be a positive integer`);
    }
  }

  return {
    cursor,
    limit: last ?? first ?? 0,
    backwards: last != null,
    sortOrder:
      sortOrder === 'asc'
        ? PbSortOrder.SORT_ORDER_ASC
        : sortOrder === 'desc'
          ? PbSortOrder.SORT_ORDER_DESC
          : PbSortOrder.SORT_ORDER_UNSPECIFIED
  };
}

function fromPbGrant(grant: PbGrant): GetGrantResult {
  return {
    id: grant.getId(),
    startMethods: grant.getStartMethodsList(),
    continueToken: grant.getContinueToken(),
    continueId: grant.getContinueId(),
    interactionNonce: grant.getInteractionNonce(),
    state: grant.getState(),
    client: grant.getClient(),
    subjectIds: grant.getSubjectIdsList().map(fromPbSubjectId),
    accesses: grant.getAccessesList().map(fromPbAccessItem),
    finishMethod: grant.getFinishMethod(),
    finishUri: grant.getFinishUri(),
    finishNonce: grant.getFinishNonce(),
    interaction: fromPbInteraction(grant.getInteraction()),
    lastContinuedAt: grant.getLastContinuedAt(),
    createdAt: grant.getCreatedAt()
  };
}

function fromPbCreateGrantResponse(
  response: PbCreateGrantResponse
): CreateGrantResult {
  return {
    id: response.getId(),
    continueId: response.getContinueId(),
    continueToken: response.getContinueToken(),
    interactionNonce: response.getInteractionNonce() || undefined,
    accessTokenValue: response.getAccessTokenValue() || undefined,
    accessTokenManagementId: response.getAccessTokenManagementId() || undefined,
    accessTokenExpiresIn: response.hasAccessTokenExpiresInSeconds()
      ? response.getAccessTokenExpiresInSeconds()
      : undefined,
    access: response.getAccessList().map(fromPbAccessItem),
    subjectIds: response.getSubIdsList().map(fromPbSubjectId)
  };
}

function fromPbContinueGrantResponse(
  response: PbContinueGrantResponse
): ContinueGrantResult {
  return {
    id: response.getId(),
    accessTokenValue: response.getAccessTokenValue() || undefined,
    accessTokenManagementId: response.getAccessTokenManagementId() || undefined,
    accessTokenExpiresIn: response.hasAccessTokenExpiresInSeconds()
      ? response.getAccessTokenExpiresInSeconds()
      : undefined,
    access: response.getAccessList().map(fromPbAccessItem),
    continueId: response.getContinueId(),
    continueToken: response.getContinueToken()
  };
}

function fromPbRotateTokenResponse(
  response: PbRotateTokenResponse
): RotateTokenResult {
  return {
    grantId: response.getGrantId(),
    newAccessTokenValue: response.getNewAccessTokenValue(),
    newAccessTokenManagementId: response.getNewAccessTokenManagementId(),
    newAccessTokenExpiresIn: response.getNewAccessTokenExpiresInSeconds(),
    access: response.getAccessList().map(fromPbAccessItem)
  };
}

function fromPbIntrospectTokenResponse(
  response: PbIntrospectTokenResponse
): IntrospectTokenResult {
  const spentAmounts = response.getSpentAmounts();
  return {
    active: response.getActive(),
    grantId: response.getGrantId(),
    access: response.getAccessList().map(fromPbAccessItem),
    ...(spentAmounts
      ? { spentAmounts: fromPbGrantSpentAmounts(spentAmounts) }
      : {})
  };
}

function fromPbGrantSpentAmounts(
  response: PbGrantSpentAmounts
): GrantSpentAmountsResult {
  const intervalDebit = response.getIntervalSpentDebitAmount();
  const intervalReceive = response.getIntervalSpentReceiveAmount();

  return {
    grantId: response.getId(),
    totalSpentDebitAmount: BigInt(response.getTotalSpentDebitAmount()),
    totalSpentReceiveAmount: BigInt(response.getTotalSpentReceiveAmount()),
    intervalSpentDebitAmount: intervalDebit ? BigInt(intervalDebit) : undefined,
    intervalSpentReceiveAmount: intervalReceive
      ? BigInt(intervalReceive)
      : undefined
  };
}

function fromPbStartInteractionResponse(
  response: PbStartInteractionResponse
): StartInteractionResult {
  return {
    id: response.getId(),
    nonce: response.getNonce(),
    clientUri: response.getClientUri(),
    clientName: response.getClientName()
  };
}
