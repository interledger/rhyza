import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PalClient } from 'pal-client-lib';
import { PaymentsClient } from 'payments-client-lib';
import { quoteRoutes } from '../../src/routes/quotes.js';
import { createTestApp } from './helpers.js';

function quoteApp() {
  const app = createTestApp();
  app.register(quoteRoutes, {
    palClient: {
      resolveWalletAddressByAlias: async () => null
    } as unknown as PalClient,
    paymentsClient: {} as PaymentsClient
  });
  return app;
}

test('POST /quotes requires exactly one payment-intent identifier', async () => {
  const app = quoteApp();
  const base = { walletAddress: 'https://wallet.example/alice' };

  for (const payload of [
    base,
    {
      ...base,
      paymentIntentId: 'intent-1',
      paymentIntentUrl: 'https://remote.example/incoming-payments/intent-1'
    }
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/quotes',
      payload
    });

    assert.equal(response.statusCode, 400);
    assert.equal(typeof response.json().error, 'string');
  }
});

test('POST /quotes creates the quote without a client', async () => {
  let createArgs: unknown[] | undefined;
  const app = createTestApp();
  await app.register(quoteRoutes, {
    palClient: {
      resolveWalletAddressByAlias: async () => ({
        id: 'wa-1',
        publicName: 'Alice',
        assetCode: 'USD',
        assetScale: 2,
        isActive: true
      })
    } as unknown as PalClient,
    paymentsClient: {
      createQuote: async (...args: unknown[]) => {
        createArgs = args;
        return {
          id: 'quote-1',
          paymentIntentId: 'intent-1',
          senderWalletAddress: 'https://wallet.example/alice',
          senderWalletAddressId: 'wa-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          expiresAt: '2026-01-01T00:10:00.000Z',
          debitAmount: 100n,
          receiveAmount: 100n,
          exchangeRate: 1,
          receiveAssetCode: 'USD',
          receiveAssetScale: 2
        };
      }
    } as unknown as PaymentsClient
  });

  const response = await app.inject({
    method: 'POST',
    url: '/quotes',
    payload: {
      walletAddress: 'https://wallet.example/alice',
      paymentIntentId: 'intent-1',
      debitAmount: '100'
    }
  });

  assert.equal(response.statusCode, 201);
  assert.equal(createArgs?.length, 6);
  assert.equal(createArgs?.[7], undefined);
});

test('POST /quotes accepts either payment-intent identifier', async () => {
  const app = quoteApp();
  const base = { walletAddress: 'https://wallet.example/alice' };

  for (const payload of [
    { ...base, paymentIntentId: 'intent-1' },
    {
      ...base,
      paymentIntentUrl: 'https://remote.example/incoming-payments/intent-1'
    }
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/quotes',
      payload
    });

    // Validation passed and the handler attempted to resolve the wallet.
    assert.equal(response.statusCode, 404);
  }
});
