import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IIlpClientHttp, IIlpClientPeer, IlpClient } from 'ilp-client-lib';
import {
  PalClient,
  PalClientInvalidArgumentError,
  PalClientPeerAlreadyActiveError,
  PalClientPeerAlreadyExistsError,
  PalClientPeerAlreadyInactiveError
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
      getPeer: async () => null,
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
      getPeer: async () => null,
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
      getPeer: async () => null,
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
  assert.equal(response.json().code, 'PEER_EXISTS');
  assert.equal(ilpCalled, false);
});

test('POST /peers rejects an invalid ILP static address before creating anything', async () => {
  const calls: string[] = [];
  const app = createTestApp();
  app.register(peerRoutes, {
    palClient: {
      getPeer: async () => null,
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
      getPeer: async () => null,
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
      getPeer: async () => null,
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
      getPeer: async () => null,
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
      getPeer: async () => null,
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
  assert.equal(response.json().code, 'ROUTE_PREFIX_TAKEN');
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

type PalPeer = NonNullable<Awaited<ReturnType<PalClient['getPeer']>>>;

// PAL and the ILP connector service holding one peer, as far as the peer
// routes use them. Each call is recorded; `ilpFails` makes the ILP
// connector service refuse to store a peer.
function fakeRhyza(
  options: { pal?: PalPeer | null; ilp?: IIlpClientPeer | null } = {}
) {
  const state = {
    calls: [] as string[],
    pal: options.pal ?? null,
    ilp: options.ilp ?? null,
    ilpFails: false
  };
  const palClient = {
    getPeer: async () => state.pal,
    createPeer: async (
      id: string,
      name: string,
      assetCode: string,
      assetScale: number,
      staticAddress: string,
      routePrefixes: string[]
    ) => {
      state.calls.push('pal.create');
      state.pal = {
        id,
        name,
        assetCode,
        assetScale,
        active: true,
        ledgerAccounts: null,
        communicationMethodDefinition: {
          type: 'ILP',
          staticAddress,
          routePrefixes: routePrefixes.map((p) => p.replace(/[.]$/, ''))
        }
      };
    },
    activatePeer: async () => {
      state.calls.push('pal.activate');
      if (state.pal?.active) {
        throw new PalClientPeerAlreadyActiveError('already active');
      }
      state.pal = { ...state.pal!, active: true };
    },
    deactivatePeer: async () => {
      state.calls.push('pal.deactivate');
      if (!state.pal?.active) {
        throw new PalClientPeerAlreadyInactiveError('already inactive');
      }
      state.pal = { ...state.pal!, active: false };
    }
  } as unknown as PalClient;
  const store =
    (verb: string) =>
    async (id: string, http: IIlpClientHttp, isActive?: boolean) => {
      state.calls.push(`ilp.${verb}:${isActive}`);
      if (state.ilpFails) {
        throw new Error('connector unavailable');
      }
      state.ilp = { id, http, isActive };
      return state.ilp;
    };
  const ilpClient = {
    getPeer: async () => state.ilp,
    createPeer: store('create'),
    updatePeer: store('update')
  } as unknown as IlpClient;

  const app = createTestApp();
  app.register(peerRoutes, { palClient, ilpClient });
  return { app, state };
}

const postPeer = (
  app: ReturnType<typeof createTestApp>,
  payload: object = peerPayload
) => app.inject({ method: 'POST', url: '/peers', payload });

test('POST /peers repeated after a 502 finishes the peer and activates it again', async () => {
  const { app, state } = fakeRhyza();
  state.ilpFails = true;
  const first = await postPeer(app);
  assert.equal(first.statusCode, 502);
  assert.match(first.json().error, /repeat the request/);
  assert.equal(state.pal?.active, false);

  state.ilpFails = false;
  state.calls.length = 0;
  const retry = await postPeer(app);

  assert.equal(retry.statusCode, 201);
  assert.deepEqual(retry.json(), { id: 'peer-1' });
  assert.deepEqual(state.calls, ['ilp.create:undefined', 'pal.activate']);
  assert.equal(state.pal?.active, true);
  assert.deepEqual(state.ilp?.http, peerPayload.http);
});

test('POST /peers repeated with the same settings answers 200 and changes nothing', async () => {
  const { app, state } = fakeRhyza();
  const payload = { ...peerPayload, ilpRoutePrefixes: ['test.das.'] };
  assert.equal((await postPeer(app, payload)).statusCode, 201);
  state.calls.length = 0;

  // PAL keeps the prefix without its dot; it is still the same prefix
  for (const ilpRoutePrefixes of [['test.das.'], ['test.das']]) {
    const repeat = await postPeer(app, { ...peerPayload, ilpRoutePrefixes });
    assert.equal(repeat.statusCode, 200);
    assert.deepEqual(repeat.json(), { id: 'peer-1' });
  }
  assert.deepEqual(state.calls, []);
});

test('POST /peers repeated does not activate a peer that was deactivated on purpose', async () => {
  const { app, state } = fakeRhyza();
  await postPeer(app);
  state.pal = { ...state.pal!, active: false };
  state.calls.length = 0;

  const repeat = await postPeer(app);
  assert.equal(repeat.statusCode, 200);
  assert.deepEqual(state.calls, []);
  assert.equal(state.pal.active, false);
});

test('POST /peers with an existing id and other settings answers 409 PEER_EXISTS', async () => {
  const { app, state } = fakeRhyza();
  await postPeer(app);
  state.calls.length = 0;

  for (const payload of [
    { ...peerPayload, assetScale: 9 },
    { ...peerPayload, ilpStaticAddress: 'g.peer.other' },
    { ...peerPayload, ilpRoutePrefixes: ['test.das'] }
  ]) {
    const response = await postPeer(app, payload);
    assert.equal(response.statusCode, 409, JSON.stringify(payload));
    assert.equal(response.json().code, 'PEER_EXISTS');
  }

  const otherToken = await postPeer(app, {
    ...peerPayload,
    http: {
      outgoing: { ...peerPayload.http.outgoing, authToken: 'rotated' }
    }
  });
  assert.equal(otherToken.statusCode, 409);
  assert.equal(otherToken.json().code, 'PEER_EXISTS');
  assert.match(otherToken.json().error, /PUT \/peers\/peer-1\/http/);
  assert.deepEqual(state.calls, []);
});

test('POST /peers repeated while the ILP connector service still fails answers 502 again', async () => {
  const { app, state } = fakeRhyza();
  state.ilpFails = true;
  await postPeer(app);

  const retry = await postPeer(app);
  assert.equal(retry.statusCode, 502);
  assert.equal(state.pal?.active, false);
  assert.equal(state.ilp, null);
});

test('GET /peers/:id reads a peer without its tokens', async () => {
  const { app } = fakeRhyza();
  await postPeer(app, {
    ...peerPayload,
    ilpRoutePrefixes: ['test.das.'],
    http: { ...peerPayload.http, incoming: { authToken: 'incoming-secret' } }
  });

  const response = await app.inject({ method: 'GET', url: '/peers/peer-1' });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    id: 'peer-1',
    name: 'Peer One',
    assetCode: 'USD',
    assetScale: 2,
    ilpStaticAddress: 'g.peer.one',
    ilpRoutePrefixes: ['test.das'],
    isActive: true,
    connector: {
      configured: true,
      endpoint: 'https://peer.example/ilp',
      callbackEndpoint: 'https://rhyza.example/ilp/callback',
      hasIncomingToken: true
    }
  });
  assert.doesNotMatch(response.body, /secret/);
});

test('GET /peers/:id shows a half-created peer as inactive and not configured', async () => {
  const { app, state } = fakeRhyza();
  state.ilpFails = true;
  await postPeer(app);

  const response = await app.inject({ method: 'GET', url: '/peers/peer-1' });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().isActive, false);
  assert.deepEqual(response.json().connector, { configured: false });
});

test('GET /peers/:id answers 404 for an unknown peer', async () => {
  const { app } = fakeRhyza();
  const response = await app.inject({ method: 'GET', url: '/peers/nope' });
  assert.equal(response.statusCode, 404);
});

const rotated = {
  outgoing: {
    endpoint: 'https://peer.example/v2/ilp',
    callbackEndpoint: 'https://rhyza.example/ilp/callback',
    authToken: 'rotated'
  },
  incoming: { authToken: 'rotated-incoming' }
};

test('PUT /peers/:id/http replaces the connector settings and keeps the peer active or not', async () => {
  const { app, state } = fakeRhyza();
  await postPeer(app, { ...peerPayload, isActive: false });
  state.calls.length = 0;

  const response = await app.inject({
    method: 'PUT',
    url: '/peers/peer-1/http',
    payload: rotated
  });

  assert.equal(response.statusCode, 204);
  assert.deepEqual(state.calls, ['ilp.update:false']);
  assert.deepEqual(state.ilp?.http, rotated);
  // A POST with the old settings now differs from the peer
  assert.equal((await postPeer(app)).statusCode, 409);
});

test('PUT /peers/:id/http creates the settings of a half-created peer', async () => {
  const { app, state } = fakeRhyza();
  state.ilpFails = true;
  await postPeer(app);
  state.ilpFails = false;
  state.calls.length = 0;

  const response = await app.inject({
    method: 'PUT',
    url: '/peers/peer-1/http',
    payload: rotated
  });

  assert.equal(response.statusCode, 204);
  // The peer stays inactive, as PAL has it, until it is activated
  assert.deepEqual(state.calls, ['ilp.create:false']);
  assert.deepEqual(state.ilp?.http, rotated);
});

test('PUT /peers/:id/http answers 404 for an unknown peer, 400 for a bad body, and 502 when the ILP connector service fails', async () => {
  const { app, state } = fakeRhyza();
  const unknown = await app.inject({
    method: 'PUT',
    url: '/peers/peer-1/http',
    payload: rotated
  });
  assert.equal(unknown.statusCode, 404);

  await postPeer(app);
  const bad = await app.inject({
    method: 'PUT',
    url: '/peers/peer-1/http',
    payload: { outgoing: { endpoint: 'https://peer.example/ilp' } }
  });
  assert.equal(bad.statusCode, 400);

  state.ilpFails = true;
  const failed = await app.inject({
    method: 'PUT',
    url: '/peers/peer-1/http',
    payload: rotated
  });
  assert.equal(failed.statusCode, 502);
  assert.match(failed.json().error, /Repeat the request/);
  assert.deepEqual(state.ilp?.http, peerPayload.http);
});
