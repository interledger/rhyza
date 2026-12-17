'use strict';

import assert from 'node:assert';
import { describe, test } from 'node:test';
import { ConsoleLogger, ICache } from 'common-types-lib';
import { IPacketCorrelation, IPeer } from 'ilp-domain-lib';
import { InMemoryPeerRepository } from '../../src/in-memory-peer-repository';
import {
  CachedPeerRepository,
  parsePacketCorrelation
} from '../../src/cached-peer-repository';

class MapCache implements ICache<IPacketCorrelation> {
  readonly values = new Map<string, IPacketCorrelation>();
  readonly ttls = new Map<string, number>();
  throwOnSet = false;
  throwOnGet = false;

  async get(key: string): Promise<IPacketCorrelation | undefined> {
    if (this.throwOnGet) {
      throw new Error('cache get failed');
    }
    return this.values.get(key);
  }

  async getKeyExpiry(key: string): Promise<number | undefined> {
    return this.ttls.get(key);
  }

  async set(key: string, value: IPacketCorrelation): Promise<boolean> {
    return this.setWithTtl(key, value, 1);
  }

  async setWithTtl(
    key: string,
    value: IPacketCorrelation,
    ttlMs: number
  ): Promise<boolean> {
    if (this.throwOnSet) {
      throw new Error('cache set failed');
    }
    this.values.set(key, value);
    this.ttls.set(key, ttlMs);
    return true;
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
    this.ttls.delete(key);
  }
}

const packet = (): IPacketCorrelation => ({
  kind: 'QUOTE',
  state: 'PENDING',
  packetId: 'packet-1',
  peerId: 'peer-1',
  paymentIntentId: 'intent-1',
  expiresAt: new Date(Date.now() + 30_000),
  quoteId: 'packet-1',
  requestId: 'req-1',
  inboundPrepare: {
    destinationIlpAddress: 'g.us.alice',
    amount: '100',
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    executionCondition: Buffer.alloc(32).toString('base64'),
    data: Buffer.alloc(0).toString('base64')
  }
});

const peer: IPeer = {
  peerId: 'peer-1',
  http: {
    outgoing: {
      endpoint: 'https://peer.example/ilp',
      callbackEndpoint: 'https://peer.example/ilp/callback',
      authToken: 't'
    }
  }
};

describe('CachedPeerRepository', () => {
  test('storePacket writes Mongo first, then the cache', async () => {
    const inner = new InMemoryPeerRepository();
    const cache = new MapCache();
    const repo = new CachedPeerRepository(inner, new ConsoleLogger(), cache);

    await repo.storePacket(packet());

    assert.ok(await inner.fetchPacketById('packet-1'));
    assert.ok(cache.values.has('ilp:packet:packet-1'));
    const ttl = cache.ttls.get('ilp:packet:packet-1');
    assert.ok(ttl !== undefined && ttl <= 30_000);
    assert.ok(ttl! > 1_000);
  });

  test('a failed cache update drops the stale row so the next read hits Mongo', async () => {
    const inner = new InMemoryPeerRepository();
    const cache = new MapCache();
    const repo = new CachedPeerRepository(inner, new ConsoleLogger(), cache);
    const pending = {
      ...packet(),
      sharedSecret: 'secret-should-not-survive'
    };
    await repo.storePacket(pending);
    assert.equal((await repo.fetchPacketById('packet-1'))?.state, 'PENDING');

    cache.throwOnSet = true;
    await repo.updatePacket({
      ...pending,
      state: 'REJECTED',
      sharedSecret: undefined
    });
    cache.throwOnSet = false;

    const fetched = await repo.fetchPacketById('packet-1');
    assert.equal(fetched?.state, 'REJECTED');
    assert.equal(fetched?.sharedSecret, undefined);
    assert.equal(cache.values.get('ilp:packet:packet-1')?.state, 'REJECTED');
  });

  test('a cache write failure does not fail the Mongo write', async () => {
    const inner = new InMemoryPeerRepository();
    const cache = new MapCache();
    cache.throwOnSet = true;
    const repo = new CachedPeerRepository(inner, new ConsoleLogger(), cache);

    await repo.storePacket(packet());

    assert.ok(await inner.fetchPacketById('packet-1'));
    assert.equal(cache.values.size, 0);
  });

  test('fetchPacketById returns the cached row without reading Mongo', async () => {
    const inner = new InMemoryPeerRepository();
    const cache = new MapCache();
    const repo = new CachedPeerRepository(inner, new ConsoleLogger(), cache);
    const stored = packet();
    await cache.setWithTtl('ilp:packet:packet-1', stored, 60_000);

    const fetched = await repo.fetchPacketById('packet-1');
    assert.equal(fetched?.packetId, 'packet-1');
    assert.equal(await inner.fetchPacketById('packet-1'), undefined);
  });

  test('a fresh read skips a stale cached row and replaces it', async () => {
    const inner = new InMemoryPeerRepository();
    const cache = new MapCache();
    const repo = new CachedPeerRepository(inner, new ConsoleLogger(), cache);
    await repo.storePacket(packet());
    await inner.updatePacket({ ...packet(), state: 'REJECTED' });
    assert.equal((await repo.fetchPacketById('packet-1'))?.state, 'PENDING');

    const fetched = await repo.fetchPacketById('packet-1', { fresh: true });

    assert.equal(fetched?.state, 'REJECTED');
    assert.equal(cache.values.get('ilp:packet:packet-1')?.state, 'REJECTED');
  });

  test('a cache miss loads Mongo and backfills Redis', async () => {
    const inner = new InMemoryPeerRepository();
    const cache = new MapCache();
    const repo = new CachedPeerRepository(inner, new ConsoleLogger(), cache);
    await inner.storePacket(packet());

    const fetched = await repo.fetchPacketById('packet-1');
    assert.equal(fetched?.packetId, 'packet-1');
    assert.ok(cache.values.has('ilp:packet:packet-1'));
  });

  test('a cache read failure falls back to Mongo', async () => {
    const inner = new InMemoryPeerRepository();
    const cache = new MapCache();
    cache.throwOnGet = true;
    const repo = new CachedPeerRepository(inner, new ConsoleLogger(), cache);
    await inner.storePacket(packet());

    const fetched = await repo.fetchPacketById('packet-1');
    assert.equal(fetched?.packetId, 'packet-1');
  });

  test('peer config is not cached', async () => {
    const inner = new InMemoryPeerRepository();
    const cache = new MapCache();
    const repo = new CachedPeerRepository(inner, new ConsoleLogger(), cache);

    await repo.store(peer);
    const fetched = await repo.fetchById('peer-1');
    assert.equal(fetched?.peerId, 'peer-1');
    assert.equal(cache.values.size, 0);
  });

  test('without a cache, packets go straight to the store', async () => {
    const inner = new InMemoryPeerRepository();
    const repo = new CachedPeerRepository(inner, new ConsoleLogger());

    await repo.storePacket(packet());
    const fetched = await repo.fetchPacketById('packet-1');
    assert.equal(fetched?.packetId, 'packet-1');
  });

  test('a late fulfill time read back from the cache is a Date again', () => {
    const lateFulfilledAt = new Date('2026-12-15T12:00:00.000Z');
    const stored: IPacketCorrelation = {
      kind: 'PAYMENT',
      state: 'REJECTED',
      packetId: 'packet-1',
      peerId: 'peer-1',
      paymentIntentId: 'intent-1',
      paymentId: 'pay-1',
      requestId: 'req-1',
      expiresAt: new Date('2026-12-15T11:59:59.000Z'),
      amount: '10',
      lateFulfilledAt
    };

    const revived = parsePacketCorrelation(JSON.stringify(stored));

    assert.ok(revived.kind === 'PAYMENT');
    assert.ok(revived.lateFulfilledAt instanceof Date);
    assert.deepEqual(revived.lateFulfilledAt, lateFulfilledAt);
    assert.ok(revived.expiresAt instanceof Date);
  });

  // Packets used to be cached with Mongo's _id, which came back as a string
  // and made the packet's next update fail.
  test('a packet cached with an _id is read without it', () => {
    const revived = parsePacketCorrelation(
      JSON.stringify({
        _id: '6941f0c2a1b2c3d4e5f60718',
        kind: 'QUOTE',
        state: 'PENDING',
        packetId: 'packet-1',
        peerId: 'peer-1',
        paymentIntentId: 'intent-1',
        quoteId: 'quote-1',
        requestId: 'req-1',
        expiresAt: new Date('2026-12-15T11:59:59.000Z')
      })
    );

    assert.equal('_id' in revived, false);
    assert.equal(revived.packetId, 'packet-1');
  });

  test('late-fulfilled packets are read from the store, filtered by peer and time, oldest first', async () => {
    const inner = new InMemoryPeerRepository();
    const repo = new CachedPeerRepository(
      inner,
      new ConsoleLogger(),
      new MapCache()
    );
    const t0 = new Date('2026-12-15T12:00:00.000Z');
    const payment = (
      packetId: string,
      peerId: string,
      lateFulfilledAt?: Date
    ): IPacketCorrelation => ({
      kind: 'PAYMENT',
      state: 'REJECTED',
      packetId,
      peerId,
      paymentIntentId: 'intent-1',
      paymentId: `pay-${packetId}`,
      requestId: `req-${packetId}`,
      expiresAt: new Date(t0.getTime() - 1_000),
      ...(lateFulfilledAt ? { lateFulfilledAt } : {})
    });
    await inner.storePacket(
      payment('later', 'peer-1', new Date(t0.getTime() + 2_000))
    );
    await inner.storePacket(payment('at-since', 'peer-1', t0));
    await inner.storePacket(
      payment('before', 'peer-1', new Date(t0.getTime() - 1))
    );
    await inner.storePacket(payment('in-time', 'peer-1'));
    await inner.storePacket(payment('other', 'peer-2', t0));

    const late = await repo.fetchLateFulfilledPackets('peer-1', t0);

    assert.deepEqual(
      late.map((p) => p.packetId),
      ['at-since', 'later']
    );
  });
});
