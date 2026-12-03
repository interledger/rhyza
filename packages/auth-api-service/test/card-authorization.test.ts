import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ServiceError, status } from '@grpc/grpc-js';
import {
  AccessItem,
  AccessLimits,
  AUTH_ERROR_NAME_METADATA_KEY,
  AuthErrorName,
  CardAuthorization,
  CardAuthorizationDecisionRequest,
  CardAuthorizationDecisionResponse,
  CreateGrantResponse,
  GetGrantRequest,
  Grant,
  GrantRequest,
  SignatureData
} from 'auth-public-types-lib';
import {
  ApproveCardAuthorizationCmd,
  CardAuthorizationFailedEvent,
  CardAuthorizationDecisionFailedEvent,
  DeclineCardAuthorizationCmd,
  CardAuthorizationGrantApprovedEvent,
  CardAuthorizationGrantDeclinedEvent,
  CardAuthorizationRequestedEvent,
  CreateCardAuthorizationGrantCmd,
  CreateGrantCmd,
  GrantCreateFailedEvent,
  GrantState,
  IGrant,
  IGrantRepository
} from 'auth-domain-lib';
import { IMessage, IMessageConsumer, IMessageProducer } from 'common-types-lib';

import { AuthServiceServer } from '../src/grpc/grpc-service';

type Callback = (
  error: ServiceError | null,
  response?: CreateGrantResponse
) => void;

interface Harness {
  server: AuthServiceServer;
  sent: CreateCardAuthorizationGrantCmd[];
  deliver(...events: IMessage[]): Promise<void>;
}

function makeHarness(
  cardAuthorizationTimeoutMs = 1_000,
  repo = {} as IGrantRepository
): Harness {
  const sent: CreateGrantCmd[] = [];
  let batchFn: (messages: IMessage[]) => Promise<void> = async () => {};

  const producer = {
    send: async (msg: IMessage) => {
      sent.push(msg as CreateCardAuthorizationGrantCmd);
      return [];
    }
  } as unknown as IMessageProducer;
  const consumer = {
    setBatchCallbackFn: (fn: typeof batchFn) => {
      batchFn = fn;
    }
  } as unknown as IMessageConsumer;

  const server = new AuthServiceServer(
    'test',
    '127.0.0.1:0',
    producer,
    consumer,
    repo,
    undefined,
    cardAuthorizationTimeoutMs
  );

  return { server, sent, deliver: (...events) => batchFn(events) };
}

function makeGrantRequest({ card = true } = {}): GrantRequest {
  const limits = new AccessLimits();
  limits.setReceiver('https://merchant.example/incoming-payments/1');
  limits.setReceiveAmountValue('100');
  limits.setAssetCode('USD');
  limits.setAssetScale(2);

  const access = new AccessItem();
  access.setType('OUTGOING_PAYMENT');
  access.setActionsList(['CREATE']);
  access.setIdentifier('https://wallet.example/alice');
  access.setLimits(limits);
  if (card) {
    const cardAuthorization = new CardAuthorization();
    cardAuthorization.setTlvData('9F02060000000001009F1A020840');
    cardAuthorization.setRequestId(randomUUID());
    access.setCardAuthorization(cardAuthorization);
  }

  const signatureData = new SignatureData();
  signatureData.setUrl('https://auth.example/');
  signatureData.setMethod('POST');
  signatureData.setHeaders('{}');
  signatureData.setKid('key-1');

  const request = new GrantRequest();
  request.setClient('https://merchant.example/pos');
  request.setAccessList([access]);
  request.setSignatureData(signatureData);
  return request;
}

// Calls a server handler the way gRPC would, and resolves with what it
// answers.
function call(
  server: AuthServiceServer,
  handler: '_handleCreateGrantWithCardAuthorization' | '_handleUnary',
  request: GrantRequest
): { answered: Promise<Parameters<Callback>>; started: Promise<void> } {
  let resolve!: (args: Parameters<Callback>) => void;
  const answered = new Promise<Parameters<Callback>>((r) => (resolve = r));
  const started = (
    server as unknown as Record<
      string,
      (call: unknown, callback: Callback) => Promise<void>
    >
  )[handler]({ request, getDeadline: () => Infinity }, (error, response) =>
    resolve([error, response])
  );
  return { answered, started };
}

function requestedEvent(cmd: CreateGrantCmd): CardAuthorizationRequestedEvent {
  const [access] = cmd.payload.access;
  return new CardAuthorizationRequestedEvent(
    {
      id: cmd.payload.id,
      identifier: access.identifier,
      client: cmd.payload.client,
      limits: access.limits!,
      cardAuthorization: access.cardAuthorization!
    },
    cmd.requestId
  );
}

function failedEvent(cmd: CreateGrantCmd): GrantCreateFailedEvent {
  return new GrantCreateFailedEvent(
    {
      grantId: cmd.payload.id,
      errorName: AuthErrorName.InvalidGrantInput,
      errorType: 'InvalidArgument',
      message: 'invalid grant input'
    },
    cmd.requestId
  );
}

function errorName(error: ServiceError | null): unknown {
  return error?.metadata?.get(AUTH_ERROR_NAME_METADATA_KEY)[0];
}

describe('createGrantWithCardAuthorization', () => {
  let harness: Harness;

  beforeEach(() => {
    harness = makeHarness();
  });

  for (const [decision, Event] of [
    ['approved', CardAuthorizationGrantApprovedEvent],
    ['declined', CardAuthorizationGrantDeclinedEvent]
  ] as const) {
    it(`answers with the grant once it is ${decision}`, async () => {
      const { answered, started } = call(
        harness.server,
        '_handleCreateGrantWithCardAuthorization',
        makeGrantRequest()
      );
      await started;
      const [cmd] = harness.sent;
      const grantId = cmd.payload.id;

      await harness.deliver(requestedEvent(cmd));
      // The decision comes from the Admin API callback's own request.
      await harness.deliver(
        new Event(
          {
            id: grantId,
            continueId: 'continue-1',
            continueToken: 'continue-token',
            accessTokenValue: 'token',
            accessTokenManagementId: 'manage-1',
            accessTokenExpiresInSeconds: 600
          },
          randomUUID()
        )
      );

      const [error, response] = await answered;
      assert.equal(error, null);
      assert.equal(response?.getId(), grantId);
      assert.equal(response?.getAccessTokenValue(), 'token');
      assert.equal(response?.getContinueId(), 'continue-1');
    });
  }

  it('answers with the card authorization result on the access', async () => {
    const { answered, started } = call(
      harness.server,
      '_handleCreateGrantWithCardAuthorization',
      makeGrantRequest()
    );
    await started;
    const [cmd] = harness.sent;
    const [access] = cmd.payload.access;
    await harness.deliver(requestedEvent(cmd));

    await harness.deliver(
      new CardAuthorizationGrantDeclinedEvent(
        {
          id: cmd.payload.id,
          accessTokenValue: 'token',
          access: [
            {
              type: 'OUTGOING_PAYMENT',
              actions: ['CREATE'],
              identifier: access.identifier,
              limits: {
                ...access.limits!,
                receiveAmount: '0' as unknown as bigint
              },
              cardAuthorization: {
                requestId: access.cardAuthorization!.requestId,
                tlvData: '8A023035'
              }
            }
          ]
        },
        randomUUID()
      )
    );

    const [, response] = await answered;
    const [responseAccess] = response?.getAccessList() ?? [];
    assert.equal(responseAccess.getLimits()?.getReceiveAmountValue(), '0');
    const cardAuthorization = responseAccess.getCardAuthorization();
    assert.equal(cardAuthorization?.getTlvData(), '8A023035');
    assert.equal(
      cardAuthorization?.getRequestId(),
      access.cardAuthorization!.requestId
    );
    assert.equal(cardAuthorization?.hasPinBlock(), false);
    assert.equal(cardAuthorization?.hasPwk(), false);
  });

  it('ignores decisions on other grants', async () => {
    const harness = makeHarness(50);
    const { answered, started } = call(
      harness.server,
      '_handleCreateGrantWithCardAuthorization',
      makeGrantRequest()
    );
    await started;
    await harness.deliver(requestedEvent(harness.sent[0]));

    await harness.deliver(
      new CardAuthorizationGrantApprovedEvent(
        { id: randomUUID() },
        randomUUID()
      )
    );

    const [error] = await answered;
    assert.equal(errorName(error), AuthErrorName.CardAuthorizationTimeout);
  });

  for (const [name, errorType, code] of [
    [
      AuthErrorName.InvalidGrantInput,
      'InvalidArgument',
      status.INVALID_ARGUMENT
    ],
    [
      AuthErrorName.UnauthorizedRequest,
      'PermissionDenied',
      status.PERMISSION_DENIED
    ]
  ] as const) {
    it(`answers right away with ${name} when a precheck fails`, async () => {
      const { answered, started } = call(
        harness.server,
        '_handleCreateGrantWithCardAuthorization',
        makeGrantRequest()
      );
      await started;
      const [cmd] = harness.sent;

      await harness.deliver(
        new CardAuthorizationFailedEvent(
          {
            grantId: cmd.payload.id,
            errorName: name,
            errorType,
            message: 'precheck failed',
            client: cmd.payload.client
          },
          cmd.requestId
        )
      );

      const [error] = await answered;
      assert.equal(error?.code, code);
      assert.equal(errorName(error), name);
    });
  }

  it('fails with CardAuthorizationTimeoutError when no decision comes in time', async () => {
    const harness = makeHarness(20);
    const { answered, started } = call(
      harness.server,
      '_handleCreateGrantWithCardAuthorization',
      makeGrantRequest()
    );
    await started;
    const [cmd] = harness.sent;
    await harness.deliver(requestedEvent(cmd));

    const [error] = await answered;
    assert.equal(error?.code, status.UNAVAILABLE);
    assert.equal(errorName(error), AuthErrorName.CardAuthorizationTimeout);

    // A late decision is dropped, not answered a second time.
    await harness.deliver(
      new CardAuthorizationGrantApprovedEvent(
        { id: cmd.payload.id },
        randomUUID()
      )
    );
  });

  it('times out when the grant is never created', async () => {
    const harness = makeHarness(20);
    const { answered } = call(
      harness.server,
      '_handleCreateGrantWithCardAuthorization',
      makeGrantRequest()
    );

    const [error] = await answered;
    assert.equal(errorName(error), AuthErrorName.CardAuthorizationTimeout);
  });

  it('puts the decision deadline on the command', async () => {
    const harness = makeHarness(10_000);
    const before = Date.now();
    const { started } = call(
      harness.server,
      '_handleCreateGrantWithCardAuthorization',
      makeGrantRequest()
    );
    await started;
    const after = Date.now();

    const [cmd] = harness.sent;
    assert.equal(cmd.msgName, CreateCardAuthorizationGrantCmd.name);
    const deadline = Date.parse(cmd.payload.cardAuthorizationDeadline);
    assert.ok(deadline >= before + 10_000 && deadline <= after + 10_000);

    // Answer the RPC so its timer doesn't keep the test running.
    await harness.deliver(failedEvent(cmd));
  });
});

describe('createGrant', () => {
  it('sends a CreateGrantCmd', async () => {
    const harness = makeHarness();
    const { answered, started } = call(
      harness.server,
      '_handleUnary',
      makeGrantRequest({ card: false })
    );
    await started;

    const [cmd] = harness.sent;
    assert.equal(cmd.msgName, CreateGrantCmd.name);

    // Answer the RPC so its timer doesn't keep the test running.
    await harness.deliver(failedEvent(cmd));
    await answered;
  });
});

describe('approveCardAuthorization and declineCardAuthorization', () => {
  // Calls the decision handler for `Cmd` the way gRPC would.
  function decide(
    server: AuthServiceServer,
    Cmd:
      | typeof ApproveCardAuthorizationCmd
      | typeof DeclineCardAuthorizationCmd,
    grantId: string
  ) {
    const request = new CardAuthorizationDecisionRequest();
    request.setId(grantId);
    request.setTlvData('8A023030');
    let resolve!: (
      args: [ServiceError | null, CardAuthorizationDecisionResponse?]
    ) => void;
    const answered = new Promise<
      [ServiceError | null, CardAuthorizationDecisionResponse?]
    >((r) => (resolve = r));
    const handlerName =
      Cmd === ApproveCardAuthorizationCmd
        ? '_handleApproveCardAuthorization'
        : '_handleDeclineCardAuthorization';
    const started = (
      server as unknown as Record<
        string,
        (call: unknown, callback: unknown) => Promise<void>
      >
    )[handlerName](
      { request, getDeadline: () => Infinity },
      (
        error: ServiceError | null,
        response?: CardAuthorizationDecisionResponse
      ) => resolve([error, response])
    );
    return { answered, started };
  }

  for (const [Cmd, Event] of [
    [ApproveCardAuthorizationCmd, CardAuthorizationGrantApprovedEvent],
    [DeclineCardAuthorizationCmd, CardAuthorizationGrantDeclinedEvent]
  ] as const) {
    it(`${Event.name} answers both the callback and the waiting grant request`, async () => {
      const harness = makeHarness();
      const grantRequest = call(
        harness.server,
        '_handleCreateGrantWithCardAuthorization',
        makeGrantRequest()
      );
      await grantRequest.started;
      const [createCmd] = harness.sent;
      const grantId = createCmd.payload.id;
      await harness.deliver(requestedEvent(createCmd));

      const callback = decide(harness.server, Cmd, grantId);
      await callback.started;
      const decisionCmd = harness.sent[1] as unknown as InstanceType<
        typeof Cmd
      >;
      assert.equal(decisionCmd.msgName, Cmd.name);
      assert.deepEqual(decisionCmd.payload, {
        id: grantId,
        tlvData: '8A023030'
      });

      await harness.deliver(new Event({ id: grantId }, decisionCmd.requestId));

      const [callbackError, callbackResponse] = await callback.answered;
      assert.equal(callbackError, null);
      assert.equal(callbackResponse?.getId(), grantId);
      const [grantError, grantResponse] = await grantRequest.answered;
      assert.equal(grantError, null);
      assert.equal(grantResponse?.getId(), grantId);
    });
  }

  it('answers only the callback when the decision is rejected', async () => {
    const harness = makeHarness(50);
    const grantRequest = call(
      harness.server,
      '_handleCreateGrantWithCardAuthorization',
      makeGrantRequest()
    );
    await grantRequest.started;
    const [createCmd] = harness.sent;
    await harness.deliver(requestedEvent(createCmd));

    const callback = decide(
      harness.server,
      ApproveCardAuthorizationCmd,
      createCmd.payload.id
    );
    await callback.started;
    const decisionCmd = harness.sent[1];
    await harness.deliver(
      new CardAuthorizationDecisionFailedEvent(
        {
          grantId: createCmd.payload.id,
          errorName: AuthErrorName.CardAuthorizationFinalized,
          errorType: 'FailedPrecondition',
          message: 'card authorization finalized'
        },
        decisionCmd.requestId
      )
    );

    const [callbackError] = await callback.answered;
    assert.equal(callbackError?.code, status.FAILED_PRECONDITION);
    assert.equal(
      errorName(callbackError),
      AuthErrorName.CardAuthorizationFinalized
    );
    // The grant request is still waiting, so it ends as a timeout.
    const [grantError] = await grantRequest.answered;
    assert.equal(errorName(grantError), AuthErrorName.CardAuthorizationTimeout);
  });
});

describe('getGrant', () => {
  it('leaves out the card authorization result', async () => {
    const grant: IGrant = {
      id: randomUUID(),
      createdAt: new Date(),
      state: GrantState.ISSUED,
      client: 'https://merchant.example/pos',
      accesses: [
        {
          type: 'OUTGOING_PAYMENT',
          actions: ['CREATE'],
          identifier: 'https://wallet.example/alice',
          cardAuthorization: { requestId: randomUUID(), tlvData: '8A023030' }
        }
      ],
      accessTokens: []
    };
    const { server } = makeHarness(1_000, {
      fetchByIds: async () => [grant]
    } as unknown as IGrantRepository);
    const request = new GetGrantRequest();
    request.setId(grant.id);

    const response = await new Promise<Grant | undefined>((resolve) =>
      (
        server as unknown as {
          _handleGetGrant(
            call: unknown,
            callback: (error: unknown, response?: Grant) => void
          ): Promise<void>;
        }
      )._handleGetGrant({ request }, (_error, response) => resolve(response))
    );

    const [access] = response?.getAccessesList() ?? [];
    assert.equal(access.getIdentifier(), 'https://wallet.example/alice');
    assert.equal(access.hasCardAuthorization(), false);
  });
});
