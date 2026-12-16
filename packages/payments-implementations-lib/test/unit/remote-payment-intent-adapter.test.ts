'use strict';

import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { afterEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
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

  test('imports a completed incoming payment as completed', async () => {
    servePublicRead(PUBLIC_ANSWER);
    const { reader } = grantedReader();

    const details = await new RemotePaymentIntentAdapter({
      read: async (url, authServer) => ({
        ...(await reader.read(url, authServer)),
        completed: true
      })
    }).fetchPaymentIntent(INCOMING_PAYMENT_URL);

    assert.equal(details.state, PaymentIntentState.COMPLETED);
  });

  for (const [name, authServer] of [
    ['http', 'http://10.0.0.1/'],
    ['invalid', 'not a url'],
    ['very long', `https://auth.example/${'a'.repeat(2048)}`],
    ['in an array', ['https://auth.example/']]
  ]) {
    test(`refuses an auth server URL that is ${name}, for an https payment`, async () => {
      servePublicRead({ ...PUBLIC_ANSWER, authServer });
      const { reader, calls } = grantedReader();

      await assert.rejects(
        new RemotePaymentIntentAdapter(reader).fetchPaymentIntent(
          INCOMING_PAYMENT_URL
        ),
        {
          message: `Remote incoming payment ${INCOMING_PAYMENT_URL} names an authServer that is not an https URL of at most 2048 characters`
        }
      );
      assert.deepEqual(calls, []);
    });
  }

  test('refuses an auth server that is not a web URL, for an http payment', async () => {
    const { reader, calls } = grantedReader();

    for (const authServer of ['not a url', 'ftp://auth.local/']) {
      servePublicRead({ ...PUBLIC_ANSWER, authServer });
      await assert.rejects(
        new RemotePaymentIntentAdapter(reader).fetchPaymentIntent(
          'http://wallet.local/incoming-payments/ip-1'
        ),
        /not an http or https URL of at most 2048 characters/
      );
    }
    assert.deepEqual(calls, []);
  });

  test('allows an http auth server for an http payment', async () => {
    servePublicRead({ ...PUBLIC_ANSWER, authServer: 'http://auth.local/' });
    const { reader, calls } = grantedReader();

    await new RemotePaymentIntentAdapter(reader).fetchPaymentIntent(
      'http://wallet.local/incoming-payments/ip-1'
    );

    assert.equal(calls.length, 1);
  });

  test('gives up on a public read whose body never ends', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.write('{');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;

    try {
      await assert.rejects(
        Promise.race([
          new RemotePaymentIntentAdapter(undefined, 50).fetchPaymentIntent(
            `http://127.0.0.1:${port}/ip-1`
          ),
          sleep(2000, undefined, { ref: false }).then(() => {
            throw new Error('still waiting');
          })
        ]),
        {
          message: `Failed to fetch remote incoming payment at http://127.0.0.1:${port}/ip-1: no answer within 50 ms`
        }
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
