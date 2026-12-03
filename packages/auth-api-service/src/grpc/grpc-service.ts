/* eslint-disable @typescript-eslint/no-explicit-any */
import * as path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { join } from 'path';
import { ReflectionService } from '@grpc/reflection';
import {
  sendUnaryData,
  ServerDuplexStream,
  ServerUnaryCall
} from '@grpc/grpc-js';

import {
  RhyzaAuthService,
  HealthService,
  HealthCheckRequest,
  HealthCheckResponse,
  GrantRequest,
  CreateGrantResponse,
  ContinueGrantRequest,
  RevokeGrantRequest,
  AdminRevokeGrantRequest,
  CardAuthorizationDecisionRequest,
  CardAuthorizationDecisionResponse,
  IntrospectTokenRequest,
  RotateTokenRequest,
  RevokeTokenRequest,
  StartInteractionRequest,
  StartInteractionResponse,
  AcceptInteractionRequest,
  RejectInteractionRequest,
  GetGrantRequest,
  GetGrantsPageRequest,
  GetGrantsPageResponse,
  SortOrder as PbSortOrder,
  AccessItem,
  AccessLimits,
  CardAuthorization,
  SubjectId,
  Interaction,
  ContinueGrantResponse,
  RevokeGrantResponse,
  RevokeTokenResponse,
  IntrospectTokenResponse,
  RotateTokenResponse,
  Grant,
  FinishInteractionRequest,
  FinishInteractionResponse,
  HandleInteractionChoiceResponse,
  ValidateOutgoingPaymentGrantLimitRequest,
  GrantSpentAmounts
} from 'auth-public-types-lib';

import {
  IMessage,
  IMessageConsumer,
  IMessageProducer,
  InvalidArgument,
  DEFAULT_SORT_ORDER,
  SortOrder
} from 'common-types-lib';
import { decodeCursor, encodeCursor } from 'implementations-lib';
import { CursorContext } from './cursor';
import {
  cardAuthorizationTimeoutServiceError,
  grantNotFoundServiceError,
  toServiceError
} from './errors';
import {
  ApproveCardAuthorizationCmd,
  DeclineCardAuthorizationCmd,
  CreateCardAuthorizationGrantCmd,
  CreateGrantCmd,
  CreateGrantCmdPayload,
  ContinueGrantCmd,
  RevokeGrantCmd,
  AdminRevokeGrantCmd,
  RotateTokenCmd,
  RevokeTokenCmd,
  AcceptInteractionCmd,
  RejectInteractionCmd,
  GrantCreateFailedEvent,
  GrantContinuedEvent,
  GrantContinueFailedEvent,
  IntrospectTokenCmd,
  AuthDomainEvent,
  GrantRevokedEvent,
  GrantRevokeFailedEvent,
  TokenIntrospectedEvent,
  TokenIntrospectionFailedEvent,
  TokenRotatedEvent,
  TokenRotationFailedEvent,
  TokenRevokedEvent,
  TokenRevokeFailedEvent,
  IAccessItem,
  ICardAuthorization,
  StartInteractionCmd,
  GrantInteractionStartedEvent,
  GrantInteractionStartFailedEvent,
  FinishInteractionCmd,
  GrantInteractionFinishedEvent,
  GrantInteractionFinishFailedEvent,
  GrantInteractionChoiceFailedEvent,
  GrantState,
  IGrant,
  ValidateOutgoingPaymentGrantLimitCmd,
  OutgoingPaymentGrantLimitValidatedEvent,
  OutgoingPaymentGrantLimitValidationFailedEvent,
  ISerializedSpentAmounts,
  GrantCreatedPayload,
  CardAuthorizationGrantApprovedEvent,
  CardAuthorizationGrantDeclinedEvent
} from 'auth-domain-lib';
import crypto from 'crypto';
import { IGrantRepository } from 'auth-domain-lib/src';

const PUBLIC_TYPES_LIB_PATH = require.resolve('auth-public-types-lib');
const DEFAULT_RESPONSE_TIMEOUT_MS = 120_000;
// How long the issuer ASE has to decide on a card authorization grant.
const DEFAULT_CARD_AUTHORIZATION_TIMEOUT_MS = 10_000;

interface PendingResponse {
  callback: sendUnaryData<any>;
  timer: ReturnType<typeof setTimeout>;
  // Set once a card authorization grant is created: the response then waits
  // for the issuer ASE's decision on this grant.
  grantId?: string;
}

export class AuthServiceServer {
  private static readonly DEFAULT_PAGE_LIMIT = 20;
  private static readonly MAX_PAGE_LIMIT = 100;
  private readonly _instanceId: string;
  private readonly _serverUrl: string;
  private readonly _server: grpc.Server;
  private readonly _msgProducer: IMessageProducer;
  private readonly _msgConsumer: IMessageConsumer;
  private readonly _repo: IGrantRepository;
  private readonly _responseTimeoutMs: number;
  private readonly _responseMap: Map<string, PendingResponse> = new Map();
  // Card authorization RPCs waiting for a decision, by grant id.
  private readonly _cardAuthorizationResponseMap: Map<string, PendingResponse> =
    new Map();
  private readonly _cardAuthorizationTimeoutMs: number;
  private _startedAt: number = 0;
  private _terminating: boolean = false;

  constructor(
    instanceId: string,
    serverUrl: string,
    msgProducer: IMessageProducer,
    msgConsumer: IMessageConsumer,
    repo: IGrantRepository,
    responseTimeoutMs: number = DEFAULT_RESPONSE_TIMEOUT_MS,
    cardAuthorizationTimeoutMs: number = DEFAULT_CARD_AUTHORIZATION_TIMEOUT_MS
  ) {
    this._responseTimeoutMs = responseTimeoutMs;
    this._cardAuthorizationTimeoutMs = cardAuthorizationTimeoutMs;
    this._serverUrl = serverUrl;
    this._instanceId = instanceId;
    this._msgProducer = msgProducer;
    this._msgConsumer = msgConsumer;
    this._repo = repo;

    this._msgConsumer.setBatchCallbackFn(this._handleBatch.bind(this));

    this._server = new grpc.Server({
      'grpc.max_concurrent_streams': 100,
      'grpc.max_connection_age_grace_ms': 60_000,
      'grpc.keepalive_time_ms': 10_000,
      'grpc.keepalive_timeout_ms': 5_000,
      'grpc.keepalive_permit_without_calls': 1
    });

    const protoDirPath = join(
      path.dirname(PUBLIC_TYPES_LIB_PATH),
      '/proto_files/'
    );
    const protoFilePath = join(protoDirPath, 'auth-svc.proto');
    const packageDefinition = protoLoader.loadSync(protoFilePath, {
      includeDirs: [protoDirPath]
    });
    const reflection = new ReflectionService(packageDefinition);
    reflection.addToServer(this._server);

    this._server.addService(HealthService, {
      check: this._handleUnaryHealthCheck.bind(this),
      watch: this._handleHealthWatchStream.bind(this)
    });

    this._server.addService(RhyzaAuthService, {
      createGrant: this._handleUnary.bind(this),
      createGrantWithCardAuthorization:
        this._handleCreateGrantWithCardAuthorization.bind(this),
      continueGrant: this._handleUnary.bind(this),
      revokeGrant: this._handleUnary.bind(this),
      validateOutgoingPaymentGrantLimit: this._handleUnary.bind(this),
      adminRevokeGrant: this._handleUnary.bind(this),
      approveCardAuthorization: this._handleApproveCardAuthorization.bind(this),
      declineCardAuthorization: this._handleDeclineCardAuthorization.bind(this),
      introspectToken: this._handleUnary.bind(this),
      rotateToken: this._handleUnary.bind(this),
      revokeToken: this._handleUnary.bind(this),
      startInteraction: this._handleUnary.bind(this),
      finishInteraction: this._handleUnary.bind(this),
      getGrant: this._handleGetGrant.bind(this),
      getGrantsPage: this._handleGetGrantsPage.bind(this),
      acceptInteraction: this._handleUnary.bind(this),
      rejectInteraction: this._handleUnary.bind(this)
    });
  }

  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const credentials = grpc.ServerCredentials.createInsecure();
      console.info(`Starting Auth GRPC service at: ${this._serverUrl}...`);

      this._server.bindAsync(this._serverUrl, credentials, (error) => {
        if (error !== null) {
          console.error(error);
          reject(error);
          return;
        }

        this._startedAt = Date.now();
        return resolve();
      });
    });
  }

  async stop(): Promise<void> {
    this._terminating = true;
    console.info('Stopping the server...');

    return new Promise((resolve, reject) => {
      this._server.tryShutdown((error) => {
        if (error !== undefined) {
          console.info(`Shutdown completed with error: ${error}`);
          reject(error);
          return;
        }

        console.info('Shutdown completed successfully');
        resolve();
      });
    });
  }

  private getAccessListResponse(accessItem: IAccessItem): AccessItem {
    const responseAccessItem = new AccessItem();
    responseAccessItem.setType(accessItem.type);
    responseAccessItem.setActionsList(accessItem.actions);
    if (accessItem.identifier) {
      responseAccessItem.setIdentifier(accessItem.identifier);
    }

    if (accessItem.limits) {
      const limits = new AccessLimits();
      limits.setReceiver(accessItem.limits.receiver);
      if (accessItem.limits.receiveAmount) {
        limits.setReceiveAmountValue(String(accessItem.limits.receiveAmount));
      }
      if (accessItem.limits.debitAmount) {
        limits.setDebitAmountValue(String(accessItem.limits.debitAmount));
      }
      if (accessItem.limits.assetCode) {
        limits.setAssetCode(accessItem.limits.assetCode);
      }
      if (accessItem.limits.assetScale) {
        limits.setAssetScale(accessItem.limits.assetScale);
      }
      if (accessItem.limits.interval) {
        limits.setInterval(accessItem.limits.interval);
      }
      responseAccessItem.setLimits(limits);
    }
    return responseAccessItem;
  }

  private async _handleUnaryHealthCheck(
    call: ServerUnaryCall<HealthCheckRequest, HealthCheckResponse>,
    callback: sendUnaryData<HealthCheckResponse>
  ): Promise<void> {
    callback(
      null,
      new HealthCheckResponse().setStatus(
        HealthCheckResponse.ServingStatus.SERVING
      )
    );
  }

  private async _handleHealthWatchStream(
    call: ServerDuplexStream<HealthCheckRequest, HealthCheckResponse>
  ): Promise<void> {
    call.emit('error', {
      code: grpc.status.UNIMPLEMENTED,
      message: 'Not yet implemented'
    });
  }

  private async _handleUnary(
    call: ServerUnaryCall<any, any>,
    callback: sendUnaryData<any>
  ): Promise<void> {
    if (call.request instanceof GrantRequest) {
      const commandId = crypto.randomUUID();
      const payload = this._toCreateGrantCmdPayload(call.request, commandId);
      if (!payload) {
        callback(new Error('Missing signature data'));
        return;
      }
      this._storePendingResponse(commandId, call, callback);
      await this._msgProducer.send(new CreateGrantCmd(payload, commandId));
    } else if (call.request instanceof ContinueGrantRequest) {
      const commandId = crypto.randomUUID();
      this._storePendingResponse(commandId, call, callback);

      const signatureDataMsg = call.request.getSignatureData();
      if (!signatureDataMsg) {
        callback(new Error('Missing signature data'));
        return;
      }
      const signatureData = {
        url: signatureDataMsg.getUrl(),
        method: signatureDataMsg.getMethod(),
        body: signatureDataMsg.hasBody()
          ? signatureDataMsg.getBody()
          : undefined,
        headers: JSON.parse(signatureDataMsg.getHeaders()),
        kid: signatureDataMsg.getKid()
      };

      const cmd = new ContinueGrantCmd(
        {
          id: call.request.getId(),
          continueId: call.request.getContinueId(),
          continueToken: call.request.getContinueToken(),
          interactRef: call.request.getInteractRef() || undefined,
          signatureData
        },
        commandId
      );
      await this._msgProducer.send(cmd);
    } else if (call.request instanceof RevokeGrantRequest) {
      const commandId = crypto.randomUUID();
      this._storePendingResponse(commandId, call, callback);

      const signatureDataMsg = call.request.getSignatureData();
      if (!signatureDataMsg) {
        callback(new Error('Missing signature data'));
        return;
      }
      const signatureData = {
        url: signatureDataMsg.getUrl(),
        method: signatureDataMsg.getMethod(),
        body: signatureDataMsg.hasBody()
          ? signatureDataMsg.getBody()
          : undefined,
        headers: JSON.parse(signatureDataMsg.getHeaders()),
        kid: signatureDataMsg.getKid()
      };

      const cmd = new RevokeGrantCmd(
        {
          id: call.request.getId(),
          continueId: call.request.getContinueId(),
          continueToken: call.request.getContinueToken(),
          signatureData
        },
        commandId
      );
      await this._msgProducer.send(cmd);
    } else if (call.request instanceof AdminRevokeGrantRequest) {
      const commandId = crypto.randomUUID();
      this._storePendingResponse(commandId, call, callback);

      const cmd = new AdminRevokeGrantCmd(
        {
          id: call.request.getId()
        },
        commandId
      );
      await this._msgProducer.send(cmd);
    } else if (call.request instanceof AcceptInteractionRequest) {
      const commandId = crypto.randomUUID();
      this._storePendingResponse(commandId, call, callback);

      const cmd = new AcceptInteractionCmd(
        {
          id: call.request.getId()
        },
        commandId
      );
      await this._msgProducer.send(cmd);
    } else if (call.request instanceof RejectInteractionRequest) {
      const commandId = crypto.randomUUID();
      this._storePendingResponse(commandId, call, callback);

      const cmd = new RejectInteractionCmd(
        {
          id: call.request.getId()
        },
        commandId
      );
      await this._msgProducer.send(cmd);
    } else if (call.request instanceof StartInteractionRequest) {
      const commandId = crypto.randomUUID();
      this._storePendingResponse(commandId, call, callback);

      const cmd = new StartInteractionCmd(
        {
          id: call.request.getId()
        },
        commandId
      );
      await this._msgProducer.send(cmd);
    } else if (call.request instanceof FinishInteractionRequest) {
      const commandId = crypto.randomUUID();
      this._storePendingResponse(commandId, call, callback);

      const cmd = new FinishInteractionCmd(
        {
          id: call.request.getId(),
          nonce: call.request.getNonce()
        },
        commandId
      );
      await this._msgProducer.send(cmd);
    } else if (call.request instanceof IntrospectTokenRequest) {
      const signatureDataMsg = call.request.getSignatureData();
      if (!signatureDataMsg) {
        callback(new Error('Missing signature data'));
        return;
      }
      const signatureData = {
        url: signatureDataMsg.getUrl(),
        method: signatureDataMsg.getMethod(),
        body: signatureDataMsg.hasBody()
          ? signatureDataMsg.getBody()
          : undefined,
        headers: JSON.parse(signatureDataMsg.getHeaders()),
        kid: signatureDataMsg.getKid()
      };

      const commandId = crypto.randomUUID();
      this._storePendingResponse(commandId, call, callback);

      const cmd = new IntrospectTokenCmd(
        {
          id: call.request.getId(),
          tokenValue: call.request.getTokenValue(),
          returnSpentAmounts: call.request.getReturnSpentAmounts(),
          signatureData,
          access: call.request.getAccessList().map((item: any) => ({
            type: item.getType().toString(),
            actions: item.getActionsList().map((a: any) => a.toString()),
            identifier: item.getIdentifier() || undefined,
            limits: item.getLimits()
              ? {
                  receiver: item.getLimits().getReceiver(),
                  assetCode: item.getLimits().getAssetCode(),
                  assetScale: item.getLimits().getAssetScale(),
                  debitAmount:
                    item.getLimits().getDebitAmountValue() || undefined,
                  receiveAmount:
                    item.getLimits().getReceiveAmountValue() || undefined,
                  interval: item.getLimits().getInterval()
                }
              : undefined
          }))
        },
        commandId
      );
      await this._msgProducer.send(cmd);
    } else if (call.request instanceof RotateTokenRequest) {
      const commandId = crypto.randomUUID();
      this._storePendingResponse(commandId, call, callback);

      const signatureDataMsg = call.request.getSignatureData();
      if (!signatureDataMsg) {
        callback(new Error('Missing signature data'));
        return;
      }
      const signatureData = {
        url: signatureDataMsg.getUrl(),
        method: signatureDataMsg.getMethod(),
        body: signatureDataMsg.hasBody()
          ? signatureDataMsg.getBody()
          : undefined,
        headers: JSON.parse(signatureDataMsg.getHeaders()),
        kid: signatureDataMsg.getKid()
      };

      const cmd = new RotateTokenCmd(
        {
          id: call.request.getId(),
          value: call.request.getTokenValue(),
          managementId: call.request.getManagementId(),
          signatureData
        },
        commandId
      );
      await this._msgProducer.send(cmd);
    } else if (call.request instanceof RevokeTokenRequest) {
      const commandId = crypto.randomUUID();
      this._storePendingResponse(commandId, call, callback);

      const signatureDataMsg = call.request.getSignatureData();
      if (!signatureDataMsg) {
        callback(new Error('Missing signature data'));
        return;
      }
      const signatureData = {
        url: signatureDataMsg.getUrl(),
        method: signatureDataMsg.getMethod(),
        body: signatureDataMsg.hasBody()
          ? signatureDataMsg.getBody()
          : undefined,
        headers: JSON.parse(signatureDataMsg.getHeaders()),
        kid: signatureDataMsg.getKid()
      };

      const cmd = new RevokeTokenCmd(
        {
          id: call.request.getId(),
          value: call.request.getTokenValue(),
          managementId: call.request.getManagementId(),
          signatureData
        },
        commandId
      );
      await this._msgProducer.send(cmd);
    } else if (
      call.request instanceof ValidateOutgoingPaymentGrantLimitRequest
    ) {
      const commandId = crypto.randomUUID();
      this._storePendingResponse(commandId, call, callback);

      const cmd = new ValidateOutgoingPaymentGrantLimitCmd(
        {
          id: call.request.getId(),
          debitAmountValue: call.request.getDebitAmountValue(),
          receiveAmountValue: call.request.getReceiveAmountValue(),
          createdAt: call.request.getCreatedAt()
        },
        commandId
      );
      await this._msgProducer.send(cmd);
    } else {
      callback(
        new Error(`Invalid request type: ${call.request.constructor.name}`)
      );
    }
  }

  private _toPbGrant(grant: IGrant): Grant {
    const response = new Grant();
    response.setId(grant.id);
    response.setState(grant.state);
    response.setCreatedAt(new Date(grant.createdAt).toISOString());

    if (grant.startMethods) {
      response.setStartMethodsList(grant.startMethods);
    }

    if (grant.continueToken) {
      response.setContinueToken(grant.continueToken);
      response.setContinueId(grant.id);
    }

    if (grant.client) {
      const serializedClient =
        typeof grant.client === 'string'
          ? grant.client
          : JSON.stringify(grant.client);
      response.setClient(serializedClient);
    }

    if (grant.subjectIds) {
      for (const sub of grant.subjectIds) {
        const subItem = new SubjectId();
        subItem.setId(sub.id);
        subItem.setFormat(sub.format);
        response.addSubjectIds(subItem);
      }
    }

    for (const access of grant.accesses || []) {
      response.addAccesses(this.getAccessListResponse(access));
    }

    if (grant.finishNonce) response.setFinishNonce(grant.finishNonce);

    if (grant.finishUri) response.setFinishUri(grant.finishUri);

    if (grant.finishMethod) response.setFinishMethod(grant.finishMethod);

    if (grant.interactionNonce) {
      response.setInteractionNonce(grant.interactionNonce);
    }

    if (grant.interaction) {
      const interaction = new Interaction();
      interaction.setExpiresAt(grant.interaction.expiresAt.getTime());
      interaction.setState(grant.interaction.state);
      interaction.setInteractRef(grant.interaction.interactRef);
      response.setInteraction(interaction);
    }

    return response;
  }

  private async _handleGetGrantsPage(
    call: ServerUnaryCall<GetGrantsPageRequest, GetGrantsPageResponse>,
    callback: sendUnaryData<GetGrantsPageResponse>
  ): Promise<void> {
    try {
      const request = call.request;
      const identifiers = request.getIdentifiersList();
      const cursorContext: CursorContext = {
        sortOrder: this._pageSortOrder(request.getSortOrder()),
        identifiers: identifiers.length ? identifiers : undefined,
        state: (request.getState() || undefined) as GrantState | undefined
      };
      const cursor = request.getCursor() || undefined;

      const page = await this._repo.fetchGrantsPage({
        identifiers,
        state: cursorContext.state,
        cursor: cursor && decodeCursor(cursor, cursorContext),
        limit: this._clampPageLimit(request.getLimit()),
        backwards: request.getBackwards(),
        sortOrder: cursorContext.sortOrder
      });

      const response = new GetGrantsPageResponse();
      response.setGrantsList(page.items.map((grant) => this._toPbGrant(grant)));
      response.setHasNextPage(page.hasNextPage);
      response.setHasPreviousPage(page.hasPreviousPage);
      if (page.items.length > 0) {
        response.setStartCursor(encodeCursor(page.items[0].id, cursorContext));
        response.setEndCursor(
          encodeCursor(page.items[page.items.length - 1].id, cursorContext)
        );
      }

      callback(null, response);
    } catch (err) {
      callback(this._pageErrorToStatus(err));
    }
  }

  private _clampPageLimit(limit: number): number {
    if (!limit) return AuthServiceServer.DEFAULT_PAGE_LIMIT;
    return Math.min(limit, AuthServiceServer.MAX_PAGE_LIMIT);
  }

  private _pageSortOrder(sortOrder: PbSortOrder): SortOrder {
    switch (sortOrder) {
      case PbSortOrder.SORT_ORDER_ASC:
        return 'asc';
      case PbSortOrder.SORT_ORDER_DESC:
        return 'desc';
      default:
        return DEFAULT_SORT_ORDER;
    }
  }

  private _pageErrorToStatus(err: unknown): grpc.ServiceError {
    if (err instanceof InvalidArgument) {
      return {
        code: grpc.status.INVALID_ARGUMENT,
        message: (err as Error).message
      } as grpc.ServiceError;
    }
    return {
      code: grpc.status.INTERNAL,
      message: (err as Error).message
    } as grpc.ServiceError;
  }

  private async _handleGetGrant(
    call: ServerUnaryCall<GetGrantRequest, Grant>,
    callback: sendUnaryData<Grant>
  ): Promise<void> {
    const id = call.request.getId();
    try {
      const [grant] = await this._repo.fetchByIds([id]);
      if (!grant) {
        callback(grantNotFoundServiceError());
        return;
      }

      callback(null, this._toPbGrant(grant));
    } catch (err) {
      callback({
        code: grpc.status.INTERNAL,
        message: (err as Error).message
      });
    }
  }

  private _toCreateGrantCmdPayload(
    request: GrantRequest,
    commandId: string
  ): CreateGrantCmdPayload | undefined {
    // TODO: factor out getting access list from multiple handlers.
    const accessList = request.getAccessList().map((item: any) => ({
      type: item.getType().toString(),
      actions: item.getActionsList().map((a: any) => a.toString()),
      identifier: item.getIdentifier() || undefined,
      limits: item.getLimits()
        ? {
            receiver: item.getLimits().getReceiver(),
            assetCode: item.getLimits().getAssetCode(),
            assetScale: item.getLimits().getAssetScale(),
            debitAmount: item.getLimits().getDebitAmountValue() || undefined,
            receiveAmount:
              item.getLimits().getReceiveAmountValue() || undefined,
            interval: item.getLimits().getInterval()
          }
        : undefined,
      cardAuthorization: toCardAuthorization(item.getCardAuthorization())
    }));

    const subjectIds = request
      .getSubjectIdsList()
      .map((s: any) => ({ format: s.getFormat(), id: s.getId() }));

    const finishObj = request.getFinish();
    const finish = finishObj
      ? {
          method: finishObj.getFinish().toString(),
          uri: finishObj.getUri(),
          nonce: finishObj.getNonce()
        }
      : undefined;

    const startMethods = request.getStartList().map((s: any) => s.toString());

    const signatureDataMsg = request.getSignatureData();
    if (!signatureDataMsg) {
      return undefined;
    }
    const signatureData = {
      url: signatureDataMsg.getUrl(),
      method: signatureDataMsg.getMethod(),
      body: signatureDataMsg.hasBody() ? signatureDataMsg.getBody() : undefined,
      headers: JSON.parse(signatureDataMsg.getHeaders()),
      kid: signatureDataMsg.getKid()
    };

    return {
      id: commandId,
      access: accessList,
      client: request.getClient(),
      signatureData,
      subjectIds: subjectIds,
      interact: finish
        ? { start: startMethods, finish }
        : { start: startMethods }
    };
  }

  // Waits for the issuer ASE's decision on the card grant: the pending
  // response is matched by requestId until CardAuthorizationRequestedEvent
  // names the grant, then by grant id. A failed precheck answers right away.
  // The deadline goes on the command, so the Auth BC rejects a decision after
  // the moment this RPC gives up.
  private async _handleCreateGrantWithCardAuthorization(
    call: ServerUnaryCall<GrantRequest, CreateGrantResponse>,
    callback: sendUnaryData<CreateGrantResponse>
  ): Promise<void> {
    const commandId = crypto.randomUUID();
    const payload = this._toCreateGrantCmdPayload(call.request, commandId);
    if (!payload) {
      callback(new Error('Missing signature data'));
      return;
    }

    const deadline = Date.now() + this._cardAuthorizationTimeoutMs;
    const cmd = new CreateCardAuthorizationGrantCmd(
      {
        ...payload,
        cardAuthorizationDeadline: new Date(deadline).toISOString()
      },
      commandId
    );

    const pending: PendingResponse = {
      callback,
      timer: setTimeout(() => {
        this._responseMap.delete(commandId);
        if (pending.grantId) {
          this._cardAuthorizationResponseMap.delete(pending.grantId);
        }
        pending.callback(cardAuthorizationTimeoutServiceError());
      }, deadline - Date.now())
    };
    this._responseMap.set(commandId, pending);

    await this._msgProducer.send(cmd);
  }

  private _resolveCardAuthorizationWait(
    event:
      | CardAuthorizationGrantApprovedEvent
      | CardAuthorizationGrantDeclinedEvent
  ): void {
    const grantId = event.payload.id;
    const pending = this._cardAuthorizationResponseMap.get(grantId);
    if (!pending) return;

    clearTimeout(pending.timer);
    this._cardAuthorizationResponseMap.delete(grantId);
    pending.callback(null, this._toCreateGrantResponse(event.payload));
  }

  // Sends the issuer ASE's decision to the Auth BC. The same handler serves
  // both RPCs, as they share a request message.
  private async _handleApproveCardAuthorization(
    call: ServerUnaryCall<
      CardAuthorizationDecisionRequest,
      CardAuthorizationDecisionResponse
    >,
    callback: sendUnaryData<CardAuthorizationDecisionResponse>
  ): Promise<void> {
    const commandId = crypto.randomUUID();
    this._storePendingResponse(commandId, call, callback);

    await this._msgProducer.send(
      new ApproveCardAuthorizationCmd(
        {
          id: call.request.getId(),
          tlvData: call.request.getTlvData()
        },
        commandId
      )
    );
  }

  private async _handleDeclineCardAuthorization(
    call: ServerUnaryCall<
      CardAuthorizationDecisionRequest,
      CardAuthorizationDecisionResponse
    >,
    callback: sendUnaryData<CardAuthorizationDecisionResponse>
  ): Promise<void> {
    const commandId = crypto.randomUUID();
    this._storePendingResponse(commandId, call, callback);

    await this._msgProducer.send(
      new DeclineCardAuthorizationCmd(
        {
          id: call.request.getId(),
          tlvData: call.request.getTlvData()
        },
        commandId
      )
    );
  }

  private _toCreateGrantResponse(
    payload: GrantCreatedPayload
  ): CreateGrantResponse {
    const response = new CreateGrantResponse();
    response.setId(payload.id);

    if (payload.interactionNonce) {
      response.setInteractionNonce(payload.interactionNonce);
    }

    if (payload.continueToken) {
      response.setContinueToken(payload.continueToken);
    }
    if (payload.continueId) {
      response.setContinueId(payload.continueId);
    }

    if (payload.accessTokenValue) {
      response.setAccessTokenValue(payload.accessTokenValue);
    }
    if (payload.accessTokenManagementId) {
      response.setAccessTokenManagementId(payload.accessTokenManagementId);
    }
    if (payload.accessTokenExpiresInSeconds) {
      response.setAccessTokenExpiresInSeconds(
        payload.accessTokenExpiresInSeconds
      );
    }

    for (const access of payload.access || []) {
      const responseAccess = this.getAccessListResponse(access);
      // Only the grant response to a card grant request carries the issuer
      // ASE's result: its result tlvData and the client's requestId. A stored
      // grant never has pinBlock or pwk.
      if (access.cardAuthorization?.tlvData) {
        const cardAuthorization = new CardAuthorization();
        cardAuthorization.setTlvData(access.cardAuthorization.tlvData);
        cardAuthorization.setRequestId(access.cardAuthorization.requestId);
        responseAccess.setCardAuthorization(cardAuthorization);
      }
      response.addAccess(responseAccess);
    }

    if (payload.subjectIds) {
      for (const sub of payload.subjectIds) {
        const subItem = new SubjectId();
        subItem.setId(sub.id);
        subItem.setFormat(sub.format);
        response.addSubIds(subItem);
      }
    }

    return response;
  }

  private _storePendingResponse(
    commandId: string,
    call: ServerUnaryCall<any, any>,
    callback: sendUnaryData<any>
  ): void {
    const deadline = call.getDeadline();
    let timeoutMs: number;

    if (deadline instanceof Date) {
      timeoutMs = deadline.getTime() - Date.now();
    } else if (typeof deadline === 'number' && deadline !== Infinity) {
      timeoutMs = deadline - Date.now();
    } else {
      timeoutMs = this._responseTimeoutMs;
    }

    timeoutMs = Math.max(timeoutMs, 0);

    const timer = setTimeout(() => {
      const pending = this._responseMap.get(commandId);
      if (pending) {
        this._responseMap.delete(commandId);
        pending.callback({
          code: grpc.status.DEADLINE_EXCEEDED,
          message: 'Response timeout exceeded'
        });
      }
    }, timeoutMs);

    this._responseMap.set(commandId, {
      callback,
      timer
    });
  }

  private async _handleBatch(messages: IMessage[]): Promise<void> {
    for (const message of messages) {
      await this._handleResponseEvent(message);
    }
  }

  private async _handleResponseEvent(message: IMessage): Promise<void> {
    const event = message as AuthDomainEvent;

    // A decision answers two RPCs: the waiting card grant request, matched by
    // grant id, and the Admin API callback, matched by requestId below.
    if (
      AuthDomainEvent.isCardAuthorizationGrantApprovedEvent(event) ||
      AuthDomainEvent.isCardAuthorizationGrantDeclinedEvent(event)
    ) {
      this._resolveCardAuthorizationWait(event);
    }

    const requestId = message.requestId;
    if (!requestId) return;

    const pending = this._responseMap.get(requestId);
    if (!pending) return;

    if (
      AuthDomainEvent.isCardAuthorizationGrantApprovedEvent(event) ||
      AuthDomainEvent.isCardAuthorizationGrantDeclinedEvent(event)
    ) {
      const response = new CardAuthorizationDecisionResponse();
      response.setId(event.payload.id);
      this._resolvePendingResponse(pending, requestId, null, response);
    } else if (AuthDomainEvent.isCardAuthorizationDecisionFailedEvent(event)) {
      this._resolvePendingResponse(
        pending,
        requestId,
        toServiceError(event.payload)
      );
    } else if (AuthDomainEvent.isCardAuthorizationRequestedEvent(event)) {
      const grantId = event.payload.id;
      this._responseMap.delete(requestId);
      pending.grantId = grantId;
      this._cardAuthorizationResponseMap.set(grantId, pending);
    } else if (AuthDomainEvent.isGrantCreatedEvent(event)) {
      this._resolvePendingResponse(
        pending,
        requestId,
        null,
        this._toCreateGrantResponse(event.payload)
      );
    } else if (AuthDomainEvent.isCardAuthorizationFailedEvent(event)) {
      // A card precheck failed: answer right away, with the same errors as
      // createGrant.
      this._resolvePendingResponse(
        pending,
        requestId,
        toServiceError(event.payload)
      );
    } else if (AuthDomainEvent.isGrantCreateFailedEvent(event)) {
      const payload: GrantCreateFailedEvent['payload'] = event.payload;
      this._resolvePendingResponse(pending, requestId, toServiceError(payload));
    } else if (AuthDomainEvent.isGrantContinuedEvent(event)) {
      const response = new ContinueGrantResponse();
      const payload: GrantContinuedEvent['payload'] = event.payload;

      response.setId(payload.id);
      response.setState(payload.state);

      if (payload.accessTokenValue) {
        response.setAccessTokenValue(payload.accessTokenValue);
      }

      if (payload.accessTokenManagementId) {
        response.setAccessTokenManagementId(payload.accessTokenManagementId);
      }

      if (payload.accessTokenExpiresInSeconds) {
        response.setAccessTokenExpiresInSeconds(
          payload.accessTokenExpiresInSeconds
        );
      }

      for (const access of payload.access || []) {
        response.addAccess(this.getAccessListResponse(access));
      }

      if (payload.continueId) {
        response.setContinueId(payload.continueId);
      }

      if (payload.continueToken) {
        response.setContinueToken(payload.continueToken);
      }
      this._resolvePendingResponse(pending, requestId, null, response);
    } else if (AuthDomainEvent.isGrantContinueFailedEvent(event)) {
      const payload: GrantContinueFailedEvent['payload'] = event.payload;
      this._resolvePendingResponse(pending, requestId, toServiceError(payload));
    } else if (AuthDomainEvent.isGrantRevokedEvent(event)) {
      const response = new RevokeGrantResponse();
      const payload: GrantRevokedEvent['payload'] = event.payload;
      response.setId(payload.id);
      this._resolvePendingResponse(pending, requestId, null, response);
    } else if (AuthDomainEvent.isGrantRevokeFailedEvent(event)) {
      const payload: GrantRevokeFailedEvent['payload'] = event.payload;
      this._resolvePendingResponse(pending, requestId, toServiceError(payload));
    } else if (AuthDomainEvent.isGrantInteractionFinishedEvent(event)) {
      const response = new FinishInteractionResponse();
      const payload: GrantInteractionFinishedEvent['payload'] = event.payload;
      response.setId(payload.id);
      response.setInteractNonce(payload.interactNonce);
      response.setClientNonce(payload.clientNonce);
      response.setInteractRef(payload.interactRef);
      if (payload.clientFinishUri) {
        response.setFinishUri(payload.clientFinishUri);
      }
      this._resolvePendingResponse(pending, requestId, null, response);
    } else if (AuthDomainEvent.isGrantInteractionFinishFailedEvent(event)) {
      const payload: GrantInteractionFinishFailedEvent['payload'] =
        event.payload;
      this._resolvePendingResponse(pending, requestId, toServiceError(payload));
    } else if (AuthDomainEvent.isTokenIntrospectedEvent(event)) {
      const response = new IntrospectTokenResponse();
      const payload: TokenIntrospectedEvent['payload'] = event.payload;
      response.setGrantId(payload.id);
      response.setActive(payload.active);
      for (const access of payload.access || []) {
        response.addAccess(this.getAccessListResponse(access));
      }
      if (payload.spentAmounts) {
        response.setSpentAmounts(
          this._toPbGrantSpentAmounts(payload.id, payload.spentAmounts)
        );
      }
      this._resolvePendingResponse(pending, requestId, null, response);
    } else if (AuthDomainEvent.isTokenIntrospectionFailedEvent(event)) {
      const payload: TokenIntrospectionFailedEvent['payload'] = event.payload;
      this._resolvePendingResponse(pending, requestId, toServiceError(payload));
    } else if (AuthDomainEvent.isTokenRotatedEvent(event)) {
      const response = new RotateTokenResponse();
      const payload: TokenRotatedEvent['payload'] = event.payload;
      response.setGrantId(payload.id);
      response.setNewAccessTokenValue(payload.newAccessTokenValue);
      response.setNewAccessTokenManagementId(
        payload.newAccessTokenManagementId
      );
      response.setNewAccessTokenExpiresInSeconds(
        payload.newAccessTokenExpiresInSeconds
      );
      for (const access of payload.access || []) {
        response.addAccess(this.getAccessListResponse(access));
      }
      this._resolvePendingResponse(pending, requestId, null, response);
    } else if (AuthDomainEvent.isTokenRotationFailedEvent(event)) {
      const payload: TokenRotationFailedEvent['payload'] = event.payload;
      this._resolvePendingResponse(pending, requestId, toServiceError(payload));
    } else if (AuthDomainEvent.isTokenRevokedEvent(event)) {
      const response = new RevokeTokenResponse();
      const payload: TokenRevokedEvent['payload'] = event.payload;
      response.setId(payload.id);
      this._resolvePendingResponse(pending, requestId, null, response);
    } else if (AuthDomainEvent.isTokenRevokeFailedEvent(event)) {
      const payload: TokenRevokeFailedEvent['payload'] = event.payload;
      this._resolvePendingResponse(pending, requestId, toServiceError(payload));
    } else if (AuthDomainEvent.isGrantInteractionStartedEvent(event)) {
      const response = new StartInteractionResponse();
      const payload: GrantInteractionStartedEvent['payload'] = event.payload;
      response.setId(payload.id);
      response.setNonce(payload.nonce);
      response.setClientUri(payload.clientUri);
      response.setClientName(payload.clientName);
      this._resolvePendingResponse(pending, requestId, null, response);
    } else if (AuthDomainEvent.isGrantInteractionStartFailedEvent(event)) {
      const payload: GrantInteractionStartFailedEvent['payload'] =
        event.payload;
      this._resolvePendingResponse(pending, requestId, toServiceError(payload));
    } else if (AuthDomainEvent.isGrantInteractionChoiceHandledEvent(event)) {
      const response = new HandleInteractionChoiceResponse();
      response.setSuccess(true);
      this._resolvePendingResponse(pending, requestId, null, response);
    } else if (AuthDomainEvent.isGrantInteractionChoiceFailedEvent(event)) {
      const payload: GrantInteractionChoiceFailedEvent['payload'] =
        event.payload;
      this._resolvePendingResponse(pending, requestId, toServiceError(payload));
      this._resolvePendingResponse(pending, requestId, toServiceError(payload));
    } else if (
      AuthDomainEvent.isOutgoingPaymentGrantLimitValidatedEvent(event)
    ) {
      const payload: OutgoingPaymentGrantLimitValidatedEvent['payload'] =
        event.payload;
      const response = this._toPbGrantSpentAmounts(
        payload.id,
        payload.spentAmounts
      );
      this._resolvePendingResponse(pending, requestId, null, response);
    } else if (
      AuthDomainEvent.isOutgoingPaymentGrantLimitValidationFailedEvent(event)
    ) {
      const payload: OutgoingPaymentGrantLimitValidationFailedEvent['payload'] =
        event.payload;
      this._resolvePendingResponse(pending, requestId, toServiceError(payload));
    } else {
      console.warn(
        `Unknown response event — msgName: ${message.msgName}, requestId: ${requestId}`
      );
    }
  }

  private _toPbGrantSpentAmounts(
    grantId: string,
    spentAmounts: ISerializedSpentAmounts
  ): GrantSpentAmounts {
    const response = new GrantSpentAmounts();
    response.setId(grantId);
    response.setTotalSpentDebitAmount(spentAmounts.total.debit);
    response.setTotalSpentReceiveAmount(spentAmounts.total.receive);
    if (spentAmounts.interval) {
      response.setIntervalSpentDebitAmount(spentAmounts.interval.total.debit);
      response.setIntervalSpentReceiveAmount(
        spentAmounts.interval.total.receive
      );
    }
    return response;
  }

  private _resolvePendingResponse(
    pending: PendingResponse,
    commandId: string,
    error: grpc.ServiceError | null,
    response?: any
  ): void {
    clearTimeout(pending.timer);
    this._responseMap.delete(commandId);
    pending.callback(error, response);
  }
}

function toCardAuthorization(
  cardAuthorization?: CardAuthorization
): ICardAuthorization | undefined {
  if (!cardAuthorization) {
    return undefined;
  }
  const pwk = cardAuthorization.getPwk();
  return {
    tlvData: cardAuthorization.getTlvData(),
    requestId: cardAuthorization.getRequestId(),
    pinBlock: cardAuthorization.getPinBlock() || undefined,
    pwk: pwk
      ? { key: pwk.getKey(), kvc: pwk.getKvc(), iv: pwk.getIv() }
      : undefined
  };
}
