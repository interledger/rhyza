'use strict';

import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  generateJwk,
  validateSignature
} from '@interledger/http-signature-utils';
import {
  createGrantedReader,
  openPaymentsClientConfig
} from '../../src/open-payments-client';

const PEM = generateKeyPairSync('ed25519')
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

const ENV = {
  OPEN_PAYMENTS_CLIENT_PRIVATE_KEY: PEM,
  OPEN_PAYMENTS_CLIENT_KEY_ID: 'key-1',
  OPEN_PAYMENTS_CLIENT_WALLET_ADDRESS_URL: 'https://rhyza.example/fsp'
};

describe('openPaymentsClientConfig', () => {
  test('is off when nothing is set', () => {
    assert.equal(openPaymentsClientConfig({}), undefined);
    assert.equal(
      openPaymentsClientConfig({
        OPEN_PAYMENTS_CLIENT_PRIVATE_KEY: '',
        OPEN_PAYMENTS_CLIENT_KEY_ID: '',
        OPEN_PAYMENTS_CLIENT_WALLET_ADDRESS_URL: ''
      }),
      undefined
    );
  });

  test('reads the key, its ID and the wallet address', () => {
    const config = openPaymentsClientConfig(ENV);

    assert.equal(config?.privateKey.asymmetricKeyType, 'ed25519');
    assert.equal(config?.keyId, 'key-1');
    assert.equal(config?.walletAddressUrl, 'https://rhyza.example/fsp');
  });

  for (const name of Object.keys(ENV)) {
    test(`refuses a configuration without ${name}`, () => {
      assert.throws(
        () => openPaymentsClientConfig({ ...ENV, [name]: undefined }),
        new RegExp(`${name} is not set`)
      );
    });
  }

  test('refuses a key that is not Ed25519, without printing it', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();

    for (const key of [rsa, 'not a key']) {
      assert.throws(
        () =>
          openPaymentsClientConfig({
            ...ENV,
            OPEN_PAYMENTS_CLIENT_PRIVATE_KEY: key
          }),
        (err: Error) => {
          assert.match(err.message, /OPEN_PAYMENTS_CLIENT_PRIVATE_KEY/);
          assert.ok(!err.message.includes(key.slice(0, 9)));
          return true;
        }
      );
    }
  });

  test('refuses an invalid wallet address URL', () => {
    for (const url of ['alice', 'ftp://a.example/x']) {
      assert.throws(
        () =>
          openPaymentsClientConfig({
            ...ENV,
            OPEN_PAYMENTS_CLIENT_WALLET_ADDRESS_URL: url
          }),
        /OPEN_PAYMENTS_CLIENT_WALLET_ADDRESS_URL/
      );
    }
  });
});

describe('createGrantedReader', () => {
  let server: Server;
  let base: string;
  const requests: { request: IncomingMessage; body: string }[] = [];

  before(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        requests.push({ request, body });
        response.setHeader('Content-Type', 'application/json');
        response.end(
          JSON.stringify(
            request.method === 'POST'
              ? {
                  access_token: {
                    value: 't1',
                    manage: `${base}/token/1`,
                    expires_in: 3600,
                    access: [
                      { type: 'incoming-payment', actions: ['read-all'] }
                    ]
                  },
                  continue: {
                    access_token: { value: 'c1' },
                    uri: `${base}/continue/1`
                  }
                }
              : {
                  id: `${base}/incoming-payments/ip-1`,
                  walletAddress: `${base}/bob`,
                  completed: false,
                  createdAt: '2026-12-16T00:00:00.000Z',
                  incomingAmount: {
                    value: '100000000',
                    assetCode: 'USD',
                    assetScale: 9
                  },
                  receivedAmount: {
                    value: '0',
                    assetCode: 'USD',
                    assetScale: 9
                  },
                  methods: [
                    {
                      type: 'ilp',
                      ilpAddress: 'test.example.bob',
                      sharedSecret: 'c2VjcmV0'
                    }
                  ]
                }
          )
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => server.close());

  test('identifies itself by its wallet address and signs both requests', async () => {
    const config = openPaymentsClientConfig(ENV);
    assert.ok(config);
    const reader = await createGrantedReader(config);

    const payment = await reader.read(
      `${base}/incoming-payments/ip-1`,
      `${base}/`
    );

    assert.equal(payment.methods[0]?.ilpAddress, 'test.example.bob');
    const [grant, read] = requests;
    assert.ok(grant && read);
    const grantBody = JSON.parse(grant.body);
    assert.equal(grantBody.client, 'https://rhyza.example/fsp');
    assert.ok(!('interact' in grantBody));
    assert.equal(read.request.headers.authorization, 'GNAP t1');
    const jwk = generateJwk({
      privateKey: config.privateKey,
      keyId: config.keyId
    });
    for (const { request, body } of [grant, read]) {
      assert.match(String(request.headers['signature-input']), /keyid="key-1"/);
      assert.ok(
        await validateSignature(jwk, {
          method: String(request.method),
          url: `${base}${request.url}`,
          headers: request.headers as Record<string, string>,
          body: body || undefined
        })
      );
    }
  });

  test('drops the connection of an answer that never ends', async () => {
    let closed: () => void = () => undefined;
    const connectionClosed = new Promise<void>((resolve) => (closed = resolve));
    const endless = createServer((_request, response) => {
      response.on('close', closed);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.write('{');
    });
    await new Promise<void>((resolve) =>
      endless.listen(0, '127.0.0.1', resolve)
    );
    const url = `http://127.0.0.1:${(endless.address() as AddressInfo).port}`;

    try {
      const config = openPaymentsClientConfig(ENV);
      assert.ok(config);
      const reader = await createGrantedReader(config, 100);

      await assert.rejects(reader.read(`${url}/ip-1`, `${url}/`));
      await connectionClosed;
    } finally {
      endless.closeAllConnections();
      endless.close();
    }
  });
});
