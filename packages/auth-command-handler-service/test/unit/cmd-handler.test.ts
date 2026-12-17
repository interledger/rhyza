'use strict';

import assert from 'node:assert';
import { describe, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { KeyLike } from 'crypto';
import {
  createHeaders,
  generateTestKeys
} from '@interledger/http-signature-utils';
import {
  ConsoleLogger,
  IMessage,
  IMessageConsumer,
  IMessageProducer,
  IMessageProducerAcks,
  IPage
} from 'common-types-lib';
import {
  CreateGrantCmd,
  CreateGrantCmdPayload,
  GrantAggregate,
  GrantCreatedEvent,
  GrantInteractionStartedEvent,
  GrantInteractionStartFailedEvent,
  IGrant,
  IGrantRepository,
  IJsonWebKey,
  IWalletAddressService,
  StartInteractionCmd
} from 'auth-domain-lib';
import { AuthCommandHandler } from '../../src/cmd-handler';
import { PinoLogger } from '../../../implementations-lib/dist';

class MockProducer implements IMessageProducer {
  readonly sent: IMessage[] = [];
  async send(message: IMessage | IMessage[]): Promise<IMessageProducerAcks[]> {
    this.sent.push(...(Array.isArray(message) ? message : [message]));
    return [];
  }
  async sendWithoutAcks(message: IMessage | IMessage[]): Promise<void> {
    await this.send(message);
  }
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async destroy(): Promise<void> {}
}

// Captures the batch callback the handler registers and lets the test push
// batches through it, standing in for the Kafka consumer.
class MockConsumer implements IMessageConsumer {
  private _batchCb?: (messages: IMessage[]) => Promise<void>;
  setCallbackFn(): void {}
  setBatchCallbackFn(cb: (messages: IMessage[]) => Promise<void>): void {
    this._batchCb = cb;
  }
  setFilteringFn(): void {}
  setOnRebalanceFn(): void {}
  setTopics(): void {}
  setBatchSize(): void {}
  async destroy(): Promise<void> {}
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async start(): Promise<void> {}
  async startAndWaitForRebalance(): Promise<void> {}
  async stop(): Promise<void> {}
  async deliver(messages: IMessage[]): Promise<void> {
    await this._batchCb?.(messages);
  }
}

class InMemoryGrantRepo implements IGrantRepository {
  private _store = new Map<string, IGrant>();
  async storeMany(grants: IGrant[]): Promise<void> {
    for (const grant of grants) this._store.set(grant.id, grant);
  }
  async fetchById(id: string): Promise<IGrant | undefined> {
    return this._store.get(id);
  }
  async fetchByIds(ids: string[]): Promise<IGrant[]> {
    return ids.flatMap((id) => {
      const grant = this._store.get(id);
      return grant ? [grant] : [];
    });
  }
  async storeInteractions(grants: IGrant[]): Promise<void> {
    await this.storeMany(grants);
  }
  // The update writes below are not read back by these tests.
  async storeRotatedGrants(): Promise<void> {}
  async storeContinuedGrants(): Promise<void> {}
  async claimSpcInteraction(): Promise<boolean> {
    return true;
  }
  async storeFinishedInteractiveGrants(): Promise<void> {}
  async storeRevokedGrants(): Promise<void> {}
  async storeRevokedTokens(): Promise<void> {}
  async storeUpdatedSpentAmountGrants(): Promise<void> {}
  async fetchGrantsPage(): Promise<IPage<IGrant>> {
    return {
      items: [...this._store.values()],
      hasNextPage: false,
      hasPreviousPage: false
    };
  }
}

// Resolves keys and public names for wallet-address clients registered with
// addClient; unknown wallet addresses have no keys and no name.
class StubWalletAddressService implements IWalletAddressService {
  private _keys = new Map<string, IJsonWebKey[]>();
  private _names = new Map<string, string>();
  addClient(walletAddress: string, key: IJsonWebKey, publicName: string) {
    this._keys.set(walletAddress, [key]);
    this._names.set(walletAddress, publicName);
  }
  async getWalletAddressKeys(url: string): Promise<IJsonWebKey[]> {
    return this._keys.get(url) ?? [];
  }
  async getWalletAddressPublicName(url: string): Promise<string | undefined> {
    return this._names.get(url);
  }
}

async function startedHandler(
  walletAddressService: IWalletAddressService = new StubWalletAddressService()
) {
  const producer = new MockProducer();
  const consumer = new MockConsumer();
  const aggregate = new GrantAggregate(
    new InMemoryGrantRepo(),
    walletAddressService,
    new PinoLogger()
  );
  const handler = new AuthCommandHandler(
    consumer,
    producer,
    aggregate,
    new ConsoleLogger()
  );
  await handler.start();
  return { producer, consumer };
}

const REQUEST_URL = 'https://auth.example/create';
const REQUEST_METHOD = 'POST';
const REQUEST_BODY = '{}';

async function signedSignatureData(
  privateKey: KeyLike,
  kid: string
): Promise<CreateGrantCmdPayload['signatureData']> {
  const request = {
    url: REQUEST_URL,
    method: REQUEST_METHOD,
    body: REQUEST_BODY,
    headers: {} as Record<string, string>
  };
  const signatureHeaders = await createHeaders({
    request,
    privateKey,
    keyId: kid
  });
  const headers: Record<string, string> = {
    ...request.headers,
    ...signatureHeaders
  };
  return {
    url: REQUEST_URL,
    method: REQUEST_METHOD,
    body: REQUEST_BODY,
    headers: Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])
    ) as Record<string, string>,
    kid
  };
}

describe('AuthCommandHandler — grant creation', () => {
  test('CreateGrantCmd for a non-interactive grant yields GrantCreatedEvent', async () => {
    const { producer, consumer } = await startedHandler();
    const keys = generateTestKeys();

    const commandPayloadId = randomUUID();
    const requestId = randomUUID();
    await consumer.deliver([
      new CreateGrantCmd(
        {
          id: commandPayloadId,
          client: JSON.stringify(keys.publicKey),
          signatureData: await signedSignatureData(
            keys.privateKey,
            keys.publicKey.kid
          ),
          access: [{ type: 'INCOMING_PAYMENT', actions: ['READ'] }]
        },
        requestId
      )
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === GrantCreatedEvent.name
    ) as GrantCreatedEvent;
    assert.ok(event, 'expected a GrantCreatedEvent');
    assert.equal(event.payload.id, commandPayloadId);
    assert.equal(event.requestId, requestId);
  });
});

describe('AuthCommandHandler — grant interaction', () => {
  // Interactive grants need a wallet-address client with a public name;
  // a bare JWK client is rejected (see #454).
  const CLIENT_WALLET_ADDRESS = 'https://wallet.example/client';

  async function startedInteractionHandler() {
    const keys = generateTestKeys();
    const walletAddressService = new StubWalletAddressService();
    walletAddressService.addClient(
      CLIENT_WALLET_ADDRESS,
      keys.publicKey,
      'Test Client'
    );
    const { producer, consumer } = await startedHandler(walletAddressService);
    return { producer, consumer, keys };
  }

  async function createInteractiveGrant(
    consumer: MockConsumer,
    producer: MockProducer,
    keys: ReturnType<typeof generateTestKeys>
  ): Promise<string> {
    const id = randomUUID();

    await consumer.deliver([
      new CreateGrantCmd(
        {
          id,
          client: CLIENT_WALLET_ADDRESS,
          signatureData: await signedSignatureData(
            keys.privateKey,
            keys.publicKey.kid
          ),
          access: [{ type: 'OUTGOING_PAYMENT', actions: ['CREATE'] }],
          interact: { start: ['REDIRECT'] }
        },
        randomUUID()
      )
    ]);

    const createdEvent = producer.sent.find(
      (m) => m.msgName === GrantCreatedEvent.name
    ) as GrantCreatedEvent;
    assert.ok(createdEvent, 'expected a GrantCreatedEvent');
    assert.equal(createdEvent.payload.id, id);
    return id;
  }

  test('StartInteractionCmd for a pending interactive grant yields GrantInteractionStartedEvent', async () => {
    const { producer, consumer, keys } = await startedInteractionHandler();
    const id = await createInteractiveGrant(consumer, producer, keys);

    const requestId = randomUUID();
    await consumer.deliver([new StartInteractionCmd({ id }, requestId)]);

    const event = producer.sent.find(
      (m) => m.msgName === GrantInteractionStartedEvent.name
    ) as GrantInteractionStartedEvent;
    assert.ok(event, 'expected a GrantInteractionStartedEvent');
    assert.equal(event.payload.id, id);
    assert.equal(event.payload.clientName, 'Test Client');
    assert.equal(event.requestId, requestId);
  });

  test('StartInteractionCmd for a non-interactive grant yields GrantInteractionStartFailedEvent', async () => {
    const { producer, consumer } = await startedHandler();
    const keys = generateTestKeys();
    const id = randomUUID();
    await consumer.deliver([
      new CreateGrantCmd(
        {
          id,
          client: JSON.stringify(keys.publicKey),
          signatureData: await signedSignatureData(
            keys.privateKey,
            keys.publicKey.kid
          ),
          access: [{ type: 'INCOMING_PAYMENT', actions: ['READ'] }]
        },
        randomUUID()
      )
    ]);
    assert.ok(
      producer.sent.some((m) => m.msgName === GrantCreatedEvent.name),
      'expected a GrantCreatedEvent'
    );

    const requestId = randomUUID();
    await consumer.deliver([new StartInteractionCmd({ id }, requestId)]);

    const event = producer.sent.find(
      (m) => m.msgName === GrantInteractionStartFailedEvent.name
    ) as GrantInteractionStartFailedEvent;
    assert.ok(event, 'expected a GrantInteractionStartFailedEvent');
    assert.equal(event.payload.grantId, id);
    assert.equal(event.payload.errorName, 'InvalidInteractionError');
    assert.equal(event.requestId, requestId);
  });

  test('StartInteractionCmd for an unknown grant yields GrantInteractionStartFailedEvent', async () => {
    const { producer, consumer } = await startedHandler();

    const requestId = randomUUID();
    await consumer.deliver([
      new StartInteractionCmd({ id: randomUUID() }, requestId)
    ]);

    const event = producer.sent.find(
      (m) => m.msgName === GrantInteractionStartFailedEvent.name
    ) as GrantInteractionStartFailedEvent;
    assert.ok(event, 'expected a GrantInteractionStartFailedEvent');
    assert.equal(event.payload.errorName, 'GrantNotFoundError');
    assert.equal(event.requestId, requestId);
  });
});
