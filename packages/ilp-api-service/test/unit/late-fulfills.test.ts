import { after, before, beforeEach, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { AddressInfo, createServer } from 'node:net';
import {
  IMessageConsumer,
  IMessageProducer,
  NullLogger
} from 'common-types-lib';
import { IlpClient, IlpClientPeerNotFoundError } from 'ilp-client-lib';
import { IPacketCorrelation, PacketState } from 'ilp-domain-lib';
import { InMemoryPeerRepository } from 'ilp-implementations-lib';
import { IlpServiceServer } from '../../src/grpc/grpc-service';

const SINCE = new Date('2026-12-15T15:00:00.000Z');

let repo: InMemoryPeerRepository;
let server: IlpServiceServer;
let client: IlpClient;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function storePacket(
  packetId: string,
  peerId: string,
  lateFulfilledAt?: Date,
  state: PacketState = 'REJECTED'
): Promise<void> {
  const packet: IPacketCorrelation = {
    kind: 'PAYMENT',
    state,
    packetId,
    peerId,
    paymentIntentId: 'intent-1',
    paymentId: `payment-${packetId}`,
    requestId: `internal-${packetId}`,
    expiresAt: new Date(SINCE.getTime() - 1_000),
    amount: '99999999',
    ...(lateFulfilledAt ? { lateFulfilledAt } : {})
  };
  await repo.storePacket(packet);
}

async function storePeer(peerId: string): Promise<void> {
  await repo.store({
    peerId,
    http: {
      outgoing: {
        endpoint: 'http://peer/ilp',
        callbackEndpoint: 'http://peer/ilp/callback',
        authToken: 'test-token'
      }
    }
  });
}

before(async () => {
  const url = `127.0.0.1:${await freePort()}`;
  repo = new InMemoryPeerRepository();
  server = new IlpServiceServer(
    url,
    {} as IMessageProducer,
    { setBatchCallbackFn: () => undefined } as unknown as IMessageConsumer,
    // delegates, so each test can start from an empty repository
    {
      fetchById: (id) => repo.fetchById(id),
      fetchAll: () => repo.fetchAll(),
      fetchLateFulfilledPackets: (id, since) =>
        repo.fetchLateFulfilledPackets(id, since)
    },
    new NullLogger()
  );
  await server.start();
  client = new IlpClient(url);
  await client.init();
});

beforeEach(async () => {
  repo = new InMemoryPeerRepository();
  await storePeer('peer-1');
  await storePeer('peer-2');
});

after(async () => {
  await client?.disconnect();
  await server?.stop();
});

test('lists a late fulfill by the Request-Id its peer knows, from `since` on', async () => {
  const later = new Date(SINCE.getTime() + 1);
  await storePacket('packet-later', 'peer-1', later);
  await storePacket('packet-at-since', 'peer-1', SINCE);
  await storePacket('packet-before', 'peer-1', new Date(SINCE.getTime() - 1));
  await storePacket('packet-in-time', 'peer-1', undefined, 'FULFILLED');
  await storePacket('packet-other-peer', 'peer-2', later);

  assert.deepEqual(await client.listLateFulfills('peer-1', SINCE), [
    { requestId: 'packet-at-since', amount: '99999999', fulfilledAt: SINCE },
    { requestId: 'packet-later', amount: '99999999', fulfilledAt: later }
  ]);
});

test('a peer with no late fulfills has an empty list', async () => {
  assert.deepEqual(await client.listLateFulfills('peer-1', SINCE), []);
});

test('an unknown peer is an error, not an empty list', async () => {
  await assert.rejects(
    client.listLateFulfills('nobody', SINCE),
    IlpClientPeerNotFoundError
  );
});
