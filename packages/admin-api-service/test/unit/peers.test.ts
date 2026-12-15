import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IlpClient } from 'ilp-client-lib';
import {
  PalClient,
  PalClientInvalidArgumentError,
  PalClientPeerAlreadyExistsError
} from 'pal-client-lib';
import { peerRoutes } from '../../src/routes/peers.js';
import { createTestApp } from './helpers.js';

const peerPayload = {
  id: 'peer-1',
  name: 'Peer One',
  assetCode: 'USD',
  assetScale: 2,
  ilpStaticAddress: 'g.peer.one',
  http: {
    outgoing: {
      endpoint: 'https://peer.example/ilp',
      callbackEndpoint: 'https://rhyza.example/ilp/callback',
      authToken: 'secret'
    }
  }
};

test('POST /peers creates PAL and ILP peer records', async () => {
  const calls: string[] = [];
  const app = createTestApp();
  app.register(peerRoutes, {
    palClient: {
      createPeer: async () => {
        calls.push('pal.create');
      }
    } as unknown as PalClient,
    ilpClient: {
      createPeer: async () => {
        calls.push('ilp.create');
      }
    } as unknown as IlpClient
  });

  const response = await app.inject({
    method: 'POST',
    url: '/peers',
    payload: peerPayload
  });

  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.json(), { id: 'peer-1' });
  assert.deepEqual(calls, ['pal.create', 'ilp.create']);
});

test('POST /peers deactivates the PAL peer when ILP creation fails', async () => {
  const calls: string[] = [];
  const app = createTestApp();
  app.register(peerRoutes, {
    palClient: {
      createPeer: async () => {
        calls.push('pal.create');
      },
      deactivatePeer: async () => {
        calls.push('pal.deactivate');
      }
    } as unknown as PalClient,
    ilpClient: {
      createPeer: async () => {
        calls.push('ilp.create');
        throw new Error('connector unavailable');
      }
    } as unknown as IlpClient
  });

  const response = await app.inject({
    method: 'POST',
    url: '/peers',
    payload: peerPayload
  });

  assert.equal(response.statusCode, 502);
  assert.match(response.json().error, /connector unavailable/);
  assert.deepEqual(calls, ['pal.create', 'ilp.create', 'pal.deactivate']);
});

test('POST /peers returns 409 without creating ILP config for a duplicate', async () => {
  let ilpCalled = false;
  const app = createTestApp();
  app.register(peerRoutes, {
    palClient: {
      createPeer: async () => {
        throw new Error('Peer already exists');
      }
    } as unknown as PalClient,
    ilpClient: {
      createPeer: async () => {
        ilpCalled = true;
      }
    } as unknown as IlpClient
  });

  const response = await app.inject({
    method: 'POST',
    url: '/peers',
    payload: peerPayload
  });

  assert.equal(response.statusCode, 409);
  assert.equal(ilpCalled, false);
});

test('POST /peers rejects an invalid ILP static address before creating anything', async () => {
  const calls: string[] = [];
  const app = createTestApp();
  app.register(peerRoutes, {
    palClient: {
      createPeer: async () => {
        calls.push('pal.create');
      }
    } as unknown as PalClient,
    ilpClient: {
      createPeer: async () => {
        calls.push('ilp.create');
      }
    } as unknown as IlpClient
  });

  for (const ilpStaticAddress of [
    '.*',
    'g.(bob',
    'G.bob',
    `g.${'a'.repeat(1022)}`
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/peers',
      payload: { ...peerPayload, ilpStaticAddress }
    });

    assert.equal(response.statusCode, 400, ilpStaticAddress);
    assert.match(response.json().error, /ilpStaticAddress/);
  }
  assert.deepEqual(calls, []);
});

test('POST /peers passes route prefixes to PAL, and none when left out', async () => {
  const prefixes: unknown[] = [];
  const app = createTestApp();
  app.register(peerRoutes, {
    palClient: {
      createPeer: async (...args: unknown[]) => {
        prefixes.push(args[5]);
      }
    } as unknown as PalClient,
    ilpClient: {
      createPeer: async () => {}
    } as unknown as IlpClient
  });

  for (const payload of [
    { ...peerPayload, ilpRoutePrefixes: ['test.das.'] },
    peerPayload
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/peers',
      payload
    });
    assert.equal(response.statusCode, 201);
  }
  assert.deepEqual(prefixes, [['test.das.'], []]);
});

test('POST /peers rejects an invalid route prefix before creating anything', async () => {
  const calls: string[] = [];
  const app = createTestApp();
  app.register(peerRoutes, {
    palClient: {
      createPeer: async () => {
        calls.push('pal.create');
      }
    } as unknown as PalClient,
    ilpClient: {
      createPeer: async () => {
        calls.push('ilp.create');
      }
    } as unknown as IlpClient
  });

  for (const ilpRoutePrefixes of [
    ['test..das'],
    ['nope.das'],
    [''],
    ['test.d as'],
    'test.das'
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/peers',
      payload: { ...peerPayload, ilpRoutePrefixes }
    });
    assert.equal(response.statusCode, 400, JSON.stringify(ilpRoutePrefixes));
    assert.match(response.json().error, /ilpRoutePrefixes/);
  }
  assert.deepEqual(calls, []);
});

test('POST /peers returns 400 when PAL refuses a route prefix', async () => {
  const calls: string[] = [];
  const app = createTestApp();
  app.register(peerRoutes, {
    palClient: {
      createPeer: async () => {
        throw new PalClientInvalidArgumentError(
          "Route prefix 'test.x' is not a valid ILP address prefix"
        );
      }
    } as unknown as PalClient,
    ilpClient: {
      createPeer: async () => {
        calls.push('ilp.create');
      }
    } as unknown as IlpClient
  });

  const response = await app.inject({
    method: 'POST',
    url: '/peers',
    payload: { ...peerPayload, ilpRoutePrefixes: ['test.x'] }
  });
  assert.equal(response.statusCode, 400);
  assert.deepEqual(calls, []);
});

test('POST /peers returns 409 when another peer routes by the prefix', async () => {
  const calls: string[] = [];
  const app = createTestApp();
  app.register(peerRoutes, {
    palClient: {
      createPeer: async () => {
        throw new PalClientPeerAlreadyExistsError(
          'Route prefix test.das already exists on peer gw'
        );
      }
    } as unknown as PalClient,
    ilpClient: {
      createPeer: async () => {
        calls.push('ilp.create');
      }
    } as unknown as IlpClient
  });

  const response = await app.inject({
    method: 'POST',
    url: '/peers',
    payload: { ...peerPayload, ilpRoutePrefixes: ['test.das'] }
  });
  assert.equal(response.statusCode, 409);
  assert.match(response.json().error, /test\.das/);
  assert.deepEqual(calls, []);
});

test('POST /peers validates required fields', async () => {
  const app = createTestApp();
  app.register(peerRoutes, {
    palClient: {} as PalClient,
    ilpClient: {} as IlpClient
  });

  const response = await app.inject({
    method: 'POST',
    url: '/peers',
    payload: {
      id: peerPayload.id,
      name: peerPayload.name,
      assetCode: peerPayload.assetCode,
      assetScale: peerPayload.assetScale,
      ilpStaticAddress: peerPayload.ilpStaticAddress
    }
  });

  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /http/);
});
