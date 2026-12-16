'use strict';

import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse
} from 'node:http';
import { AddressInfo } from 'node:net';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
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
  let requests: { request: IncomingMessage; body: string }[] = [];
  /** Answers a request instead of the server, when it returns true. */
  let intercept: (
    request: IncomingMessage,
    response: ServerResponse
  ) => boolean;

  let answerDelayMs: number;

  beforeEach(() => {
    requests = [];
    answerDelayMs = 0;
    intercept = () => false;
  });

  async function isSigned(sent: {
    request: IncomingMessage;
    body: string;
  }): Promise<boolean> {
    return await validateSignature(
      generateJwk({ privateKey: createPrivateKey(PEM), keyId: 'key-1' }),
      {
        method: String(sent.request.method),
        url: `${base}${sent.request.url}`,
        headers: sent.request.headers as Record<string, string>,
        body: sent.body || undefined
      }
    );
  }

  async function readPayment(deadlineMs?: number) {
    const config = openPaymentsClientConfig(ENV);
    assert.ok(config);
    const reader = await createGrantedReader(config, deadlineMs);
    return await reader.read(`${base}/incoming-payments/ip-1`, `${base}/`);
  }

  before(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', async () => {
        await sleep(answerDelayMs);
        requests.push({ request, body });
        if (intercept(request, response)) return;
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
    const payment = await readPayment();

    assert.equal(payment.methods[0]?.ilpAddress, 'test.example.bob');
    assert.equal(requests.length, 2);
    const [grant, read] = requests;
    assert.ok(grant && read);
    const grantBody = JSON.parse(grant.body);
    assert.equal(grantBody.client, 'https://rhyza.example/fsp');
    assert.ok(!('interact' in grantBody));
    assert.equal(read.request.headers.authorization, 'GNAP t1');
    for (const sent of requests) {
      const input = String(sent.request.headers['signature-input']);
      assert.match(input, /keyid="key-1"/);
      assert.ok(await isSigned(sent));
    }
    for (const covered of [
      'content-digest',
      'content-length',
      'content-type'
    ]) {
      assert.ok(
        String(grant.request.headers['signature-input']).includes(
          `"${covered}"`
        )
      );
    }
  });

  test('signs a read again when the client retries it', async () => {
    intercept = (request, response) => {
      const isFirstRead = request.method === 'GET' && requests.length === 2;
      if (isFirstRead) response.writeHead(503).end();
      return isFirstRead;
    };

    await readPayment();

    assert.equal(requests.length, 3);
    for (const sent of requests) assert.ok(await isSigned(sent));
  });

  for (const method of ['POST', 'GET']) {
    test(`does not follow a redirect of the ${method}`, async () => {
      intercept = (request, response) => {
        if (request.method !== method || request.url === '/elsewhere') {
          return false;
        }
        response.writeHead(307, { Location: `${base}/elsewhere` }).end();
        return true;
      };

      await assert.rejects(readPayment(), /no usable answer/);
      assert.ok(requests.every(({ request }) => request.url !== '/elsewhere'));
    });
  }

  test('waits for the headers as long as for the rest', async (t) => {
    // Timers run 20 times as fast: the client's own 5 seconds end after 250 ms.
    const realSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', ((
      callback: (...args: unknown[]) => void,
      ms = 0,
      ...args: unknown[]
    ) => realSetTimeout(callback, ms / 20, ...args)) as typeof setTimeout);
    answerDelayMs = 350;

    const payment = await readPayment();

    assert.equal(payment.methods[0]?.ilpAddress, 'test.example.bob');
  });

  test('sends no retry after the deadline', async () => {
    intercept = (request, response) => {
      if (request.method !== 'GET') return false;
      response.writeHead(503, { 'Retry-After': '0.3' }).end();
      return true;
    };

    await assert.rejects(readPayment(200), /no answer within 200 ms/);
    await sleep(400);

    assert.equal(requests.length, 2);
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

      await assert.rejects(
        reader.read(`${url}/ip-1`, `${url}/`),
        /no answer within 100 ms/
      );
      const isClosed = await Promise.race([
        connectionClosed.then(() => true),
        sleep(2000, false, { ref: false })
      ]);
      assert.ok(isClosed, 'the connection is still open');
    } finally {
      endless.closeAllConnections();
      endless.close();
    }
  });
});
