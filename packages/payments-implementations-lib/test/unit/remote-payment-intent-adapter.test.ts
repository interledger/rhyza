'use strict';

import { afterEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { IncomingPaymentWithPaymentMethods } from '@interledger/open-payments';
import { PaymentIntentState } from 'payments-domain-lib';
import { IGrantedIncomingPaymentReader } from '../../src/granted-incoming-payment-reader';
import { RemotePaymentIntentAdapter } from '../../src/remote-payment-intent-adapter';

const INCOMING_PAYMENT_URL = 'https://wallet.example/incoming-payments/ip-1';
const realFetch = globalThis.fetch;

function servePublicRead(body: object): void {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    })) as typeof fetch;
}

function serveIncomingPayment(ilpAddress: string): void {
  servePublicRead({
    id: INCOMING_PAYMENT_URL,
    completed: false,
    createdAt: '2026-11-24T00:00:00.000Z',
    receivedAmount: { value: '0', assetCode: 'USD', assetScale: 2 },
    authServer: 'https://auth.wallet.example',
    methods: [{ type: 'ilp', ilpAddress, sharedSecret: 'c2VjcmV0' }]
  });
}

/** The public answer Open Payments specifies: no `methods`, no `id`. */
const PUBLIC_ANSWER = {
  receivedAmount: { value: '0', assetCode: 'USD', assetScale: 9 },
  authServer: 'https://auth.wallet.example'
};

function grantedReader(ilpAddress = 'test.wallet.bob') {
  const calls: [string, string][] = [];
  const reader: IGrantedIncomingPaymentReader = {
    read: async (url, authServer) => {
      calls.push([url, authServer]);
      return {
        id: url,
        walletAddress: 'https://wallet.example/bob',
        completed: false,
        createdAt: '2026-12-16T00:00:00.000Z',
        incomingAmount: { value: '100000000', assetCode: 'USD', assetScale: 9 },
        receivedAmount: { value: '0', assetCode: 'USD', assetScale: 9 },
        methods: [{ type: 'ilp', ilpAddress, sharedSecret: 'Z3JhbnRlZA' }]
      } as IncomingPaymentWithPaymentMethods;
    }
  };
  return { reader, calls };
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

  test('uses the public read when it has an ilp method', async () => {
    serveIncomingPayment('private.rhyza.b.token');
    const { reader, calls } = grantedReader();

    const details = await new RemotePaymentIntentAdapter(
      reader
    ).fetchPaymentIntent(INCOMING_PAYMENT_URL);

    assert.equal(details.destinationIlpAddress, 'private.rhyza.b.token');
    assert.deepEqual(calls, []);
  });

  test('reads with a grant when the public read has no methods', async () => {
    servePublicRead(PUBLIC_ANSWER);
    const { reader, calls } = grantedReader();

    const details = await new RemotePaymentIntentAdapter(
      reader
    ).fetchPaymentIntent(INCOMING_PAYMENT_URL);

    assert.deepEqual(calls, [
      [INCOMING_PAYMENT_URL, 'https://auth.wallet.example']
    ]);
    assert.equal(details.id, INCOMING_PAYMENT_URL);
    assert.equal(details.destinationIlpAddress, 'test.wallet.bob');
    assert.equal(details.sharedSecret, 'Z3JhbnRlZA');
    assert.equal(details.assetCode, 'USD');
    assert.equal(details.assetScale, 9);
    assert.equal(details.incomingAmount, 100000000n);
    assert.equal(details.state, PaymentIntentState.CREATED);
  });

  test('does not ask for a grant when methods is empty', async () => {
    servePublicRead({ ...PUBLIC_ANSWER, methods: [] });
    const { reader, calls } = grantedReader();

    await assert.rejects(
      new RemotePaymentIntentAdapter(reader).fetchPaymentIntent(
        INCOMING_PAYMENT_URL
      ),
      /missing ILP sharedSecret/
    );
    assert.deepEqual(calls, []);
  });

  test('fails when the grant is refused', async () => {
    servePublicRead(PUBLIC_ANSWER);
    const refused = new Error('grant refused');

    await assert.rejects(
      new RemotePaymentIntentAdapter({
        read: async () => {
          throw refused;
        }
      }).fetchPaymentIntent(INCOMING_PAYMENT_URL),
      refused
    );
  });

  test('fails when no client is configured', async () => {
    servePublicRead(PUBLIC_ANSWER);

    await assert.rejects(
      new RemotePaymentIntentAdapter().fetchPaymentIntent(INCOMING_PAYMENT_URL),
      /needs a grant, and no Open Payments client is configured/
    );
  });

  test('fails when the answer names no auth server', async () => {
    servePublicRead({ receivedAmount: PUBLIC_ANSWER.receivedAmount });

    await assert.rejects(
      new RemotePaymentIntentAdapter(grantedReader().reader).fetchPaymentIntent(
        INCOMING_PAYMENT_URL
      ),
      /names no authServer/
    );
  });

  test('refuses an invalid ILP address from the granted read', async () => {
    servePublicRead(PUBLIC_ANSWER);

    await assert.rejects(
      new RemotePaymentIntentAdapter(
        grantedReader('.*.token').reader
      ).fetchPaymentIntent(INCOMING_PAYMENT_URL),
      /invalid ILP ilpAddress/
    );
  });
});
