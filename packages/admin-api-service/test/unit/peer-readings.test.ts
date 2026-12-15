import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IlpClient, IlpClientPeerNotFoundError } from 'ilp-client-lib';
import { PalClient } from 'pal-client-lib';
import { peerReadingRoutes } from '../../src/routes/peer-readings.js';
import { createTestApp } from './helpers.js';

const ledgerAccounts = {
  peerLiquidityAccId: 'acc-1',
  peerClearingAccId: 'acc-2',
  aseLiquidityAccId: 'acc-3',
  aseClearingAccId: 'acc-4',
  suspenseAccId: 'acc-5'
};

const peer = { id: 'peer-1', assetCode: 'USD', ledgerAccounts };

function totals(accountId: string, type: string, balance = '0') {
  return {
    accountId,
    type,
    assetCode: 'USD',
    amountScale: 20,
    balance,
    packetsIn: '0',
    packetsOut: '0'
  };
}

function createApp(clients: { pal?: object; ilp?: object }) {
  const app = createTestApp();
  app.register(peerReadingRoutes, {
    palClient: (clients.pal ?? {}) as PalClient,
    ilpClient: (clients.ilp ?? {}) as IlpClient
  });
  return app;
}

test('GET /peers/:id/balances returns the five accounts of the peer, in a fixed order', async () => {
  const app = createApp({
    pal: {
      getPeer: async (id: string) => (id === 'peer-1' ? peer : null),
      // the read side answers in any order
      getLedgerAccountTotals: async (ids: string[]) => {
        assert.deepEqual([...ids].sort(), Object.values(ledgerAccounts));
        return [
          totals('acc-5', 'SUSPENSE_ACCOUNT'),
          totals('acc-4', 'ASE_CLEARING_ACCOUNT', '5'),
          totals('acc-3', 'ASE_LIQUIDITY_ACCOUNT', '900'),
          {
            ...totals('acc-2', 'PEER_CLEARING_ACCOUNT', '-5'),
            packetsIn: '10',
            packetsOut: '15'
          },
          totals('acc-1', 'PEER_LIQUIDITY_ACCOUNT')
        ];
      }
    }
  });

  const response = await app.inject('/peers/peer-1/balances');

  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.peerId, 'peer-1');
  assert.equal(body.assetCode, 'USD');
  assert.deepEqual(
    body.accounts.map((a: { type: string }) => a.type),
    [
      'PEER_LIQUIDITY_ACCOUNT',
      'PEER_CLEARING_ACCOUNT',
      'ASE_LIQUIDITY_ACCOUNT',
      'ASE_CLEARING_ACCOUNT',
      'SUSPENSE_ACCOUNT'
    ]
  );
  assert.deepEqual(body.accounts[1], {
    type: 'PEER_CLEARING_ACCOUNT',
    amountScale: 20,
    balance: '-5',
    packetsIn: '10',
    packetsOut: '15'
  });
});

test('GET /peers/:id/balances returns no accounts while they are being created', async () => {
  const app = createApp({
    pal: { getPeer: async () => ({ ...peer, ledgerAccounts: null }) }
  });

  const response = await app.inject('/peers/peer-1/balances');

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().accounts, []);
});

test('GET /peers/:id/balances returns 404 for an unknown peer', async () => {
  const app = createApp({ pal: { getPeer: async () => null } });

  const response = await app.inject('/peers/nobody/balances');

  assert.equal(response.statusCode, 404);
  assert.match(response.json().error, /nobody/);
});

test('GET /peers/:id/late-fulfills lists the packets since the given time', async () => {
  const app = createApp({
    ilp: {
      listLateFulfills: async (peerId: string, since: Date) => {
        assert.equal(peerId, 'peer-1');
        assert.equal(since.toISOString(), '2026-12-15T15:00:00.000Z');
        return [
          {
            requestId: 'request-1',
            amount: '99999999',
            fulfilledAt: new Date('2026-12-15T15:00:01.000Z')
          }
        ];
      }
    }
  });

  const response = await app.inject({
    url: '/peers/peer-1/late-fulfills',
    query: { since: '2026-12-15T17:00:00+02:00' }
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    lateFulfills: [
      {
        requestId: 'request-1',
        amount: '99999999',
        fulfilledAt: '2026-12-15T15:00:01.000Z'
      }
    ]
  });
});

test('GET /peers/:id/late-fulfills returns 404 for an unknown peer', async () => {
  const app = createApp({
    ilp: {
      listLateFulfills: async () => {
        throw new IlpClientPeerNotFoundError(
          '5 NOT_FOUND: Peer nobody not found'
        );
      }
    }
  });

  const response = await app.inject(
    '/peers/nobody/late-fulfills?since=2026-12-15T15:00:00Z'
  );

  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error, 'Peer nobody not found');
});

for (const [name, query] of [
  ['a missing since', ''],
  ['a since that is not a date', '?since=yesterday'],
  ['a since without a time zone', '?since=2026-12-15T15:00:00'],
  // valid RFC 3339, but not a JavaScript date
  ['a since on a leap second', '?since=2016-12-31T23:59:60Z']
]) {
  test(`GET /peers/:id/late-fulfills returns 400 for ${name}`, async () => {
    const app = createApp({
      ilp: { listLateFulfills: async () => assert.fail('must not be called') }
    });

    const response = await app.inject(`/peers/peer-1/late-fulfills${query}`);

    assert.equal(response.statusCode, 400);
  });
}
