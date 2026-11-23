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
  CreateGrantResponse,
  GrantRequest,
  SignatureData
} from 'auth-public-types-lib';
import {
  CardAuthorizationGrantApprovedEvent,
  CardAuthorizationGrantDeclinedEvent,
  CardAuthorizationRequestedEvent,
  CreateCardAuthorizationGrantCmd,
  CreateGrantCmd,
  GrantCreateFailedEvent,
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

function makeHarness(cardAuthorizationTimeoutMs = 1_000): Harness {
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
    {} as IGrantRepository,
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
            accessTokenExpiresIn: 600_000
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

  it('answers right away when a precheck fails', async () => {
    const { answered, started } = call(
      harness.server,
      '_handleCreateGrantWithCardAuthorization',
      makeGrantRequest()
    );
    await started;
    const [cmd] = harness.sent;

    await harness.deliver(failedEvent(cmd));

    const [error] = await answered;
    assert.equal(error?.code, status.INVALID_ARGUMENT);
    assert.equal(errorName(error), AuthErrorName.InvalidGrantInput);
  });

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
