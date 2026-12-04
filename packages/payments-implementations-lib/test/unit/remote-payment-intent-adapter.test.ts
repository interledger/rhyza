'use strict';

import { afterEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { RemotePaymentIntentAdapter } from '../../src/remote-payment-intent-adapter';

const INCOMING_PAYMENT_URL = 'https://wallet.example/incoming-payments/ip-1';
const realFetch = globalThis.fetch;

function serveIncomingPayment(ilpAddress: string): void {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        id: INCOMING_PAYMENT_URL,
        completed: false,
        createdAt: '2026-11-24T00:00:00.000Z',
        receivedAmount: { value: '0', assetCode: 'USD', assetScale: 2 },
        authServer: 'https://auth.wallet.example',
        methods: [{ type: 'ilp', ilpAddress, sharedSecret: 'c2VjcmV0' }]
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;
}

describe('RemotePaymentIntentAdapter.fetchPaymentIntent', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('imports the ILP address of the remote incoming payment', async () => {
    serveIncomingPayment('private.rhyza.b.token');

    const details = await new RemotePaymentIntentAdapter().fetchPaymentIntent(
      INCOMING_PAYMENT_URL
    );

    assert.equal(details.destinationIlpAddress, 'private.rhyza.b.token');
  });

  test('refuses a remote incoming payment whose ILP address is invalid', async () => {
    serveIncomingPayment('.*.token');

    await assert.rejects(
      new RemotePaymentIntentAdapter().fetchPaymentIntent(INCOMING_PAYMENT_URL),
      /invalid ILP ilpAddress/
    );
  });
});
