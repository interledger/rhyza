import { beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { NullLogger } from 'common-types-lib';
import { IPalPeerDto } from 'pal-public-types-lib';
import {
  choosePeerForDestination,
  DuplicateRoutePrefixError,
  InvalidRoutePrefixError,
  normalizeRoutePrefixes,
  PeerAggregate,
  routeCandidateAddresses,
  routeMatchLength
} from '../../src';
import { MockPeerRepo } from './mocks';

function peer(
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

describe('normalizeRoutePrefixes', () => {
  test('keeps whole ILP address prefixes, dropping one trailing dot', () => {
    assert.deepEqual(normalizeRoutePrefixes(['test.das.', 'g', 'test.das']), [
      'test.das',
      'g'
    ]);
  });

  test('refuses what is not an ILP address prefix', () => {
    for (const bad of [
      '',
      '.',
      'test..das',
      'test.das..',
      '.test',
      'nope.das',
      'test.d as',
      'test.' + 'a'.repeat(1024)
    ]) {
      assert.throws(
        () => normalizeRoutePrefixes([bad]),
        InvalidRoutePrefixError,
        bad
      );
    }
  });
});

describe('routeCandidateAddresses', () => {
  test('every whole-segment prefix, the destination included', () => {
    assert.deepEqual(routeCandidateAddresses('test.das.n1.tok'), [
      'test',
      'test.das',
      'test.das.n1',
      'test.das.n1.tok'
    ]);
  });
});

describe('routeMatchLength', () => {
  test('a peer without routes matches only one segment below its address', () => {
    const plain = peer('a', 'test.rhyza.a');
    assert.equal(routeMatchLength(plain, 'test.rhyza.a.tok'), 3);
    assert.equal(routeMatchLength(plain, 'test.rhyza.a'), 0);
    assert.equal(routeMatchLength(plain, 'test.rhyza.a.x.tok'), 0);
    assert.equal(routeMatchLength(plain, 'test.rhyza.ab.tok'), 0);
  });

  test('a route prefix matches itself and below it, by whole segments', () => {
    const routed = peer('gw', 'test.das.n1', ['test.das']);
    assert.equal(routeMatchLength(routed, 'test.das'), 2);
    assert.equal(routeMatchLength(routed, 'test.das.n2.seg.tok'), 2);
    assert.equal(routeMatchLength(routed, 'test.dassie.n2.tok'), 0);
    assert.equal(routeMatchLength(routed, 'test.da'), 0);
  });

  test('its own address still counts, and the longer match wins', () => {
    const routed = peer('gw', 'test.das.n1', ['test.das']);
    assert.equal(routeMatchLength(routed, 'test.das.n1.tok'), 3);
  });

  test('a peer without ILP communication matches nothing', () => {
    const none = {
      ...peer('x', 'test.x'),
      communicationMethodDefinition: null
    };
    assert.equal(routeMatchLength(none, 'test.x.tok'), 0);
  });
});

describe('choosePeerForDestination', () => {
  const broad = peer('broad', 'test.rhyza.broad', ['test']);
  const das = peer('das', 'test.das.n1', ['test.das']);
  const plain = peer('plain', 'test.das.n2');

  test('overlapping prefixes: the longest whole-segment match wins', () => {
    const all = [broad, das, plain];
    assert.equal(choosePeerForDestination('test.das.n9.tok', all)?.id, 'das');
    assert.equal(choosePeerForDestination('test.other.tok', all)?.id, 'broad');
    // A peer's own address, one segment above, is longer than test.das.
    assert.equal(choosePeerForDestination('test.das.n2.tok', all)?.id, 'plain');
  });

  test('the order of the candidates does not matter', () => {
    assert.equal(
      choosePeerForDestination('test.das.n9.tok', [das, broad])?.id,
      'das'
    );
    assert.equal(
      choosePeerForDestination('test.das.n9.tok', [broad, das])?.id,
      'das'
    );
  });

  test('a partial segment does not match', () => {
    assert.equal(choosePeerForDestination('test.dassie.n1.tok', [das]), null);
  });

  test('with no routes configured, the choice is as before', () => {
    const a = peer('a', 'test.rhyza.a');
    const b = peer('b', 'test.rhyza.b');
    assert.equal(choosePeerForDestination('test.rhyza.b.tok', [a, b])?.id, 'b');
    assert.equal(choosePeerForDestination('test.rhyza.c.tok', [a, b]), null);
  });
});

describe('PeerAggregate route prefixes', () => {
  let repo: MockPeerRepo;
  let aggregate: PeerAggregate;

  async function create(
    id: string,
    staticAddress: string,
    routePrefixes?: string[]
  ): Promise<void> {
    await aggregate.createPeer(id, id, 'USD', 2, {
      type: 'ILP',
      staticAddress,
      routePrefixes
    });
  }

  beforeEach(() => {
    repo = new MockPeerRepo();
    aggregate = new PeerAggregate(repo, new NullLogger());
  });

  test('a peer is created with its prefixes normalized', async () => {
    await create('gw', 'test.das.n1', ['test.das.']);
    const stored = await aggregate.getPeer('gw');
    assert.deepEqual(stored?.communicationMethod?.routePrefixes, ['test.das']);
  });

  test('a peer is chosen by the longest match among stored peers', async () => {
    await create('broad', 'test.rhyza.broad', ['test']);
    await create('gw', 'test.das.n1', ['test.das']);
    await create('plain', 'test.rhyza.plain');

    const chosen = async (destination: string) =>
      (await aggregate.getPeerForIlpDestination(destination))?.id ?? null;
    assert.equal(await chosen('test.das.n9.seg.tok'), 'gw');
    assert.equal(await chosen('test.rhyza.plain.tok'), 'plain');
    assert.equal(await chosen('test.dassie.tok'), 'broad');
    assert.equal(await chosen('g.elsewhere.tok'), null);
  });

  test('an invalid prefix is refused, and no peer is stored', async () => {
    await assert.rejects(
      create('gw', 'test.das.n1', ['test..das']),
      InvalidRoutePrefixError
    );
    assert.equal(await aggregate.getPeer('gw'), null);
  });

  test('a prefix another peer routes by is refused', async () => {
    await create('gw', 'test.das.n1', ['test.das']);
    await assert.rejects(
      create('other', 'test.rhyza.other', ['test.das.']),
      DuplicateRoutePrefixError
    );
    assert.equal(await aggregate.getPeer('other'), null);
  });

  test("a prefix equal to another peer's own address is refused", async () => {
    await create('a', 'test.rhyza.a');
    await assert.rejects(
      create('b', 'test.rhyza.b', ['test.rhyza.a']),
      DuplicateRoutePrefixError
    );
  });

  test("an own address equal to another peer's prefix is refused", async () => {
    await create('gw', 'test.das.n1', ['test.das']);
    await assert.rejects(create('b', 'test.das'), DuplicateRoutePrefixError);
  });

  test('two peers with the same own address are allowed, as before', async () => {
    await create('a', 'test.rhyza.same');
    await create('b', 'test.rhyza.same');
    assert.ok(await aggregate.getPeer('b'));
  });

  test('a peer may change its own prefixes without colliding with itself', async () => {
    await create('gw', 'test.das.n1', ['test.das']);
    await aggregate.setCommunicationMethodDefinition('gw', {
      type: 'ILP',
      staticAddress: 'test.das.n1',
      routePrefixes: ['test.das', 'test.dassie']
    });
    const stored = await aggregate.getPeer('gw');
    assert.deepEqual(stored?.communicationMethod?.routePrefixes, [
      'test.das',
      'test.dassie'
    ]);
  });

  test("changing a peer's prefixes to another peer's is refused", async () => {
    await create('gw', 'test.das.n1', ['test.das']);
    await create('b', 'test.rhyza.b');
    await assert.rejects(
      aggregate.setCommunicationMethodDefinition('b', {
        type: 'ILP',
        staticAddress: 'test.rhyza.b',
        routePrefixes: ['test.das']
      }),
      DuplicateRoutePrefixError
    );
  });
});
