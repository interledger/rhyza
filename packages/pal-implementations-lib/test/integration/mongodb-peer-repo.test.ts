'use strict';

import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Db, Document, MongoClient } from 'mongodb';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { ConsoleLogger } from 'common-types-lib';
import { IPalPeerDto } from 'pal-public-types-lib';
import { MongoDbPeerRepo } from '../../src/mongo/mongodb-peer-repo';

const MONGO_IMAGE = 'mongo:8';
const MONGO_PORT = 27017;
const DB_NAME = 'pal';
const COLLECTION_NAME = 'peers';

function hasStaticAddressIndex(indexes: Document[]): boolean {
  return indexes.some(
    (index) =>
      index.key['communicationMethodDefinition.type'] === 1 &&
      index.key['communicationMethodDefinition.staticAddress'] === 1
  );
}

function hasRoutePrefixIndex(indexes: Document[]): boolean {
  return indexes.some(
    (index) =>
      index.key['communicationMethodDefinition.type'] === 1 &&
      index.key['communicationMethodDefinition.routePrefixes'] === 1
  );
}

function makePeer(
  id: string,
  staticAddress: string,
  routePrefixes?: string[]
): IPalPeerDto {
  return {
    id,
    name: id,
    assetCode: 'USD',
    assetScale: 2,
    active: true,
    communicationMethodDefinition: {
      type: 'ILP',
      staticAddress,
      routePrefixes
    },
    ledgerAccounts: null
  };
}

describe('MongoDbPeerRepo.fetchByCommsMethodAndAddress', () => {
  let container: StartedTestContainer;
  let url: string;
  let client: MongoClient;
  let db: Db;
  let repo: MongoDbPeerRepo;

  before(async () => {
    try {
      container = await new GenericContainer(MONGO_IMAGE)
        .withExposedPorts(MONGO_PORT)
        .start();
    } catch (e) {
      throw new Error(
        `Could not start ${MONGO_IMAGE} via testcontainers. ` +
          `This integration test needs a running Docker daemon. ` +
          `Cause: ${(e as Error).message}`
      );
    }
    url = `mongodb://${container.getHost()}:${container.getMappedPort(MONGO_PORT)}`;

    client = new MongoClient(url);
    await client.connect();
    db = client.db(DB_NAME);

    repo = new MongoDbPeerRepo(url, new ConsoleLogger());
    await repo.init();
  });

  beforeEach(async () => {
    await db.collection(COLLECTION_NAME).deleteMany({});
  });

  after(async () => {
    const results = await Promise.allSettled([
      repo?.destroy(),
      client?.close(),
      container?.stop()
    ]);
    const failure = results.find((r) => r.status === 'rejected');
    if (failure && failure.status === 'rejected') throw failure.reason;
  });

  test('finds the peer whose static address is the given address', async () => {
    await repo.store(makePeer('alice', 'g.alice'));
    await repo.store(makePeer('bob', 'g.bob'));

    const peer = await repo.fetchByCommsMethodAndAddress('ILP', 'g.bob');

    assert.equal(peer?.id, 'bob');
  });

  test('a wildcard address matches no peer', async () => {
    await repo.store(makePeer('alice', 'g.alice'));

    assert.equal(await repo.fetchByCommsMethodAndAddress('ILP', '.*'), null);
  });

  test('a dot in the address matches only a dot', async () => {
    await repo.store(makePeer('axb', 'g.aXb'));

    assert.equal(await repo.fetchByCommsMethodAndAddress('ILP', 'g.a.b'), null);
  });

  test('addresses that differ only in case are different peers', async () => {
    await repo.store(makePeer('bob', 'g.bob'));

    assert.equal(await repo.fetchByCommsMethodAndAddress('ILP', 'g.Bob'), null);
  });

  test('an address that is not a valid regular expression matches no peer', async () => {
    await repo.store(makePeer('bob', 'g.bob'));

    assert.equal(
      await repo.fetchByCommsMethodAndAddress('ILP', 'g.(bob'),
      null
    );
  });

  test('the collection indexes the static address', async () => {
    const indexes = await db.collection(COLLECTION_NAME).indexes();

    assert.ok(
      hasStaticAddressIndex(indexes),
      JSON.stringify(indexes.map((index) => index.key))
    );
  });

  test('init indexes the static address of a collection that already exists', async () => {
    await db.collection(COLLECTION_NAME).drop();
    await db.createCollection(COLLECTION_NAME);

    const restarted = new MongoDbPeerRepo(url, new ConsoleLogger());
    try {
      await restarted.init();
    } finally {
      await restarted.destroy();
    }

    const indexes = await db.collection(COLLECTION_NAME).indexes();
    assert.ok(
      hasStaticAddressIndex(indexes),
      JSON.stringify(indexes.map((index) => index.key))
    );
  });
});

describe('MongoDbPeerRepo.fetchByIlpRouteAddresses', () => {
  let container: StartedTestContainer;
  let url: string;
  let client: MongoClient;
  let db: Db;
  let repo: MongoDbPeerRepo;

  before(async () => {
    container = await new GenericContainer(MONGO_IMAGE)
      .withExposedPorts(MONGO_PORT)
      .start();
    url = `mongodb://${container.getHost()}:${container.getMappedPort(MONGO_PORT)}`;
    client = new MongoClient(url);
    await client.connect();
    db = client.db(DB_NAME);
    repo = new MongoDbPeerRepo(url, new ConsoleLogger());
    await repo.init();
  });

  beforeEach(async () => {
    await db.collection(COLLECTION_NAME).deleteMany({});
  });

  after(async () => {
    const results = await Promise.allSettled([
      repo?.destroy(),
      client?.close(),
      container?.stop()
    ]);
    const failure = results.find((r) => r.status === 'rejected');
    if (failure && failure.status === 'rejected') throw failure.reason;
  });

  const ids = (peers: IPalPeerDto[]) => peers.map((peer) => peer.id).sort();

  test('finds peers by own address or by route prefix', async () => {
    await repo.store(makePeer('gw', 'test.das.n1', ['test.das']));
    await repo.store(makePeer('plain', 'test.rhyza.plain'));
    await repo.store(makePeer('other', 'test.rhyza.other', ['g']));

    const found = await repo.fetchByIlpRouteAddresses([
      'test',
      'test.das',
      'test.rhyza.plain'
    ]);

    assert.deepEqual(ids(found), ['gw', 'plain']);
  });

  test('a peer stored without route prefixes is found by its own address', async () => {
    await repo.store(makePeer('old', 'test.rhyza.old'));

    assert.deepEqual(
      ids(await repo.fetchByIlpRouteAddresses(['test.rhyza.old'])),
      ['old']
    );
    assert.deepEqual(await repo.fetchByIlpRouteAddresses(['test.rhyza']), []);
  });

  test('addresses match exactly, never as patterns or partial segments', async () => {
    await repo.store(makePeer('gw', 'test.das.n1', ['test.das']));

    for (const address of [
      'test.dassie',
      'test.da',
      'test.d.s',
      '.*',
      'test.(das',
      'TEST.das'
    ]) {
      assert.deepEqual(
        await repo.fetchByIlpRouteAddresses([address]),
        [],
        address
      );
    }
  });

  test('no addresses finds no peer', async () => {
    await repo.store(makePeer('gw', 'test.das.n1', ['test.das']));

    assert.deepEqual(await repo.fetchByIlpRouteAddresses([]), []);
  });

  test('the collection indexes route prefixes', async () => {
    const indexes = await db.collection(COLLECTION_NAME).indexes();

    assert.ok(
      hasRoutePrefixIndex(indexes),
      JSON.stringify(indexes.map((index) => index.key))
    );
  });
});
