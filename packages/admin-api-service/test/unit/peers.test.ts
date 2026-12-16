import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  IIlpClientHttp,
  IIlpClientPeer,
  IlpClient,
  IlpClientPeerAlreadyExistsError
} from 'ilp-client-lib';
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

const ledgerAccounts = {
  peerLiquidityAccId: 'peer-liquidity',
  peerClearingAccId: 'peer-clearing',
  aseLiquidityAccId: 'ase-liquidity',
  aseClearingAccId: 'ase-clearing',
  suspenseAccId: 'suspense'
} as unknown as PalPeer['ledgerAccounts'];

// PAL and the ILP connector service holding one peer, as far as the peer
// routes use them. Each call is recorded; `ilpFails` makes the ILP
// connector service refuse to store a peer, and `ilpDown` makes every call
// to it fail.
function fakeRhyza(
  options: { pal?: PalPeer | null; ilp?: IIlpClientPeer | null } = {}
) {
  const state = {
    calls: [] as string[],
    pal: options.pal ?? null,
    ilp: options.ilp ?? null,
    ilpFails: false,
    ilpDown: false,
    // Runs when the ILP connector service is asked to create a peer
    onIlpCreate: undefined as (() => void) | undefined,
    activateFails: false,
    deactivateFails: false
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
        ledgerAccounts,
        communicationMethodDefinition: {
          type: 'ILP',
          staticAddress,
          routePrefixes: routePrefixes.map((p) => p.replace(/[.]$/, ''))
        }
      };
    },
    activatePeer: async () => {
      state.calls.push('pal.activate');
      if (state.activateFails) {
        throw new Error('PAL unavailable');
      }
      if (state.pal?.active) {
        throw new PalClientPeerAlreadyActiveError('already active');
      }
      state.pal = { ...state.pal!, active: true };
    },
    deactivatePeer: async () => {
      state.calls.push('pal.deactivate');
      if (state.deactivateFails) {
        throw new Error('PAL unavailable');
      }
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
      if (verb === 'create') state.onIlpCreate?.();
      if (state.ilpFails || state.ilpDown) {
        throw new Error('connector unavailable');
      }
      // As the ILP peer aggregate does, an update without isActive keeps it
      state.ilp = {
        id,
        http,
        isActive:
          isActive ?? (verb === 'update' ? state.ilp?.isActive : undefined)
      };
      return state.ilp;
    };
  const ilpClient = {
    getPeer: async () => {
      if (state.ilpDown) {
        throw new Error('connector unavailable');
      }
      return state.ilp;
    },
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
    assert.deepEqual(repeat.json(), { id: 'peer-1', isActive: true });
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
  assert.deepEqual(repeat.json(), { id: 'peer-1', isActive: false });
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
      isActive: true,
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
  // isActive is left out, so a deactivation in between isn't undone
  assert.deepEqual(state.calls, ['ilp.update:undefined']);
  assert.equal(state.ilp?.isActive, false);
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

test('POST /peers does not deactivate a peer whose settings another request stored', async () => {
  for (const pal of ['new', 'half-created']) {
    const { app, state } = fakeRhyza();
    if (pal === 'half-created') {
      state.ilpFails = true;
      await postPeer(app);
      state.ilpFails = false;
    }
    state.calls.length = 0;
    state.onIlpCreate = () => {
      state.ilp = { id: 'peer-1', http: peerPayload.http };
      throw new IlpClientPeerAlreadyExistsError('already exists');
    };

    const response = await postPeer(app);

    assert.equal(response.statusCode, 201, pal);
    assert.equal(state.calls.includes('pal.deactivate'), false, pal);
    assert.equal(state.pal?.active, true, pal);
  }
});

test('POST /peers answers 409, and leaves the peer active, when another request stored other settings', async () => {
  const { app, state } = fakeRhyza();
  state.onIlpCreate = () => {
    state.ilp = { id: 'peer-1', http: rotated };
    throw new IlpClientPeerAlreadyExistsError('already exists');
  };

  const response = await postPeer(app);

  assert.equal(response.statusCode, 409);
  assert.equal(response.json().code, 'PEER_EXISTS');
  assert.equal(state.pal?.active, true);
});

test('POST /peers succeeds when its settings were stored although the answer timed out', async () => {
  const { app, state } = fakeRhyza();
  state.onIlpCreate = () => {
    state.ilp = { id: 'peer-1', http: peerPayload.http };
    throw new Error('Response timeout exceeded');
  };

  assert.equal((await postPeer(app)).statusCode, 201);
  assert.equal(state.pal?.active, true);
});

test('POST /peers repeated says the peer is inactive when its settings arrived after the 502', async () => {
  const { app, state } = fakeRhyza();
  state.ilpFails = true;
  assert.equal((await postPeer(app)).statusCode, 502);
  // The create is processed late, then PAL's deactivation is mirrored
  state.ilp = { id: 'peer-1', http: peerPayload.http, isActive: false };

  const repeat = await postPeer(app);

  assert.equal(repeat.statusCode, 200);
  assert.deepEqual(repeat.json(), { id: 'peer-1', isActive: false });
});

test('POST /peers repeated points to the activate route when only activating fails', async () => {
  const { app, state } = fakeRhyza();
  state.ilpFails = true;
  await postPeer(app);
  state.ilpFails = false;
  state.activateFails = true;

  const repeat = await postPeer(app);
  assert.equal(repeat.statusCode, 502);
  assert.match(repeat.json().error, /POST \/peers\/peer-1\/activate/);

  const again = await postPeer(app);
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().isActive, false);
});

test('POST /peers repeated does not finish a peer that has no ledger accounts', async () => {
  const { app, state } = fakeRhyza();
  state.ilpFails = true;
  await postPeer(app);
  state.ilpFails = false;
  state.pal = { ...state.pal!, ledgerAccounts: null };
  state.calls.length = 0;

  const repeat = await postPeer(app);

  assert.equal(repeat.statusCode, 502);
  assert.match(repeat.json().error, /ledger accounts/);
  assert.deepEqual(state.calls, []);
});

test('POST /peers repeated with isActive false finishes the peer and leaves it inactive', async () => {
  const { app, state } = fakeRhyza();
  const payload = { ...peerPayload, isActive: false };
  state.ilpFails = true;
  await postPeer(app, payload);
  state.ilpFails = false;
  state.calls.length = 0;

  const repeat = await postPeer(app, payload);

  assert.equal(repeat.statusCode, 201);
  // Activating in PAL would activate the connector too
  assert.deepEqual(state.calls, ['ilp.create:false']);
});

test('GET /peers/:id shows a peer created with isActive false as inactive', async () => {
  const { app, state } = fakeRhyza();
  await postPeer(app, { ...peerPayload, isActive: false });
  assert.equal(state.pal?.active, true);

  const response = await app.inject({ method: 'GET', url: '/peers/peer-1' });

  assert.equal(response.json().isActive, false);
  assert.equal(response.json().connector.isActive, false);
});

test('POST /peers and PUT /peers/:id/http answer 400 for invalid connector settings, and store nothing', async () => {
  const { app, state } = fakeRhyza();
  const { outgoing } = rotated;
  const invalid: [object, RegExp][] = [
    [{ outgoing: { ...outgoing, endpoint: 'peer.example/ilp' } }, /endpoint/],
    [
      { outgoing: { ...outgoing, callbackEndpoint: 'ftp://rhyza.example' } },
      /callbackEndpoint/
    ],
    [{ outgoing: { ...outgoing, authToken: ' ' } }, /outgoing\.authToken/],
    [{ outgoing, incoming: { authToken: '' } }, /incoming\.authToken/]
  ];
  for (const [http, error] of invalid) {
    const response = await postPeer(app, { ...peerPayload, http });
    assert.equal(response.statusCode, 400, JSON.stringify(http));
    assert.match(response.json().error, error);
  }
  assert.deepEqual(state.calls, []);

  await postPeer(app);
  state.calls.length = 0;
  for (const [payload, error] of invalid) {
    const response = await app.inject({
      method: 'PUT',
      url: '/peers/peer-1/http',
      payload
    });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.match(response.json().error, error);
  }
  assert.deepEqual(state.calls, []);
});

test('GET /peers/:id and a repeated POST /peers answer 502 when the ILP connector service is down', async () => {
  const { app, state } = fakeRhyza();
  state.ilpDown = true;
  assert.equal((await postPeer(app)).statusCode, 502);
  state.calls.length = 0;

  const repeat = await postPeer(app);
  assert.equal(repeat.statusCode, 502);
  assert.match(repeat.json().error, /connector unavailable/);
  assert.match(repeat.json().error, /[Rr]epeat the request/);

  const read = await app.inject({ method: 'GET', url: '/peers/peer-1' });
  assert.equal(read.statusCode, 502);
  assert.match(read.json().error, /connector unavailable/);
  assert.deepEqual(state.calls, []);

  state.ilpDown = false;
  assert.equal((await postPeer(app)).statusCode, 201);
  assert.equal(state.pal?.active, true);
});

test('POST /peers does not say the peer was deactivated when that failed', async () => {
  const { app, state } = fakeRhyza();
  state.ilpFails = true;
  state.deactivateFails = true;

  const response = await postPeer(app);

  assert.equal(response.statusCode, 502);
  assert.equal(state.pal?.active, true);
  assert.doesNotMatch(response.json().error, /has been deactivated/);
  assert.match(response.json().error, /could not be deactivated/);
});

test('POST /peers repeated activates a peer that an overlapping request deactivated', async () => {
  const { app, state } = fakeRhyza();
  await postPeer(app);
  // The first request hasn't stored the settings yet when the repeat reads
  // the peer, and gives up on them while the repeat stores its own
  state.ilp = null;
  state.onIlpCreate = () => {
    state.pal = { ...state.pal!, active: false };
  };

  const repeat = await postPeer(app);

  assert.equal(repeat.statusCode, 201);
  assert.equal(state.pal?.active, true);
});

test('PUT /peers/:id/http does not create settings for a peer that has no ledger accounts', async () => {
  const { app, state } = fakeRhyza();
  state.ilpFails = true;
  await postPeer(app);
  state.ilpFails = false;
  state.pal = { ...state.pal!, active: false, ledgerAccounts: null };
  state.calls.length = 0;

  const response = await app.inject({
    method: 'PUT',
    url: '/peers/peer-1/http',
    payload: rotated
  });

  assert.equal(response.statusCode, 502);
  assert.match(response.json().error, /ledger accounts/);
  assert.deepEqual(state.calls, []);
});
