import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { ILogger, NullLogger } from 'common-types-lib';
import {
  addressExchangeConfig,
  createAddressExchange,
  DEFAULT_ADDRESS_EXCHANGE_TIMEOUT_MS
} from '../../src/address-exchange';

const MINTED = 'test.rhyza.tok123';
const TOKEN = 'exchange-secret-token';
const KEY = {
  kty: 'OKP',
  kid: 'key-1',
  alg: 'EdDSA',
  crv: 'Ed25519',
  x: 'abc'
};

type Answer = (res: http.ServerResponse) => void;

/** A stand-in for the address exchange, answering each POST with `answer`. */
let answer: Answer;
let received: { headers: http.IncomingHttpHeaders; body: string }[] = [];
let server: http.Server;
let url: string;

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      answer(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/address-exchange`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  received = [];
});

function json(status: number, body: unknown): Answer {
  return (res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
}

/** A logger that keeps its warnings, and its info lines apart. */
function warnings(): { logger: ILogger; lines: string[]; infos: string[] } {
  const lines: string[] = [];
  const infos: string[] = [];
  const logger = new NullLogger();
  logger.warn = (message: string) => {
    lines.push(message);
  };
  logger.info = (message: string) => {
    infos.push(message);
  };
  return { logger, lines, infos };
}

function exchange(logger: ILogger = new NullLogger(), timeoutMs = 1_000) {
  return createAddressExchange({ url, token: TOKEN, timeoutMs }, logger);
}

const request = {
  client: 'https://node.example/.well-known/pay',
  ilpAddress: MINTED,
  assetCode: 'USD',
  assetScale: 9
};

describe('the address-exchange hook', () => {
  test('posts the client, the minted address and the asset, with its bearer token', async () => {
    answer = (res) => res.writeHead(204).end();
    await exchange()(request);

    assert.equal(received.length, 1);
    const [call] = received;
    assert.equal(call!.headers['authorization'], `Bearer ${TOKEN}`);
    assert.equal(call!.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(call!.body), {
      client: 'https://node.example/.well-known/pay',
      ilpAddress: MINTED,
      assetCode: 'USD',
      assetScale: 9
    });
  });

  test('sends a key client as its JSON text', async () => {
    answer = (res) => res.writeHead(204).end();
    await exchange()({ ...request, client: KEY });
    assert.equal(JSON.parse(received[0]!.body).client, JSON.stringify(KEY));
  });

  test('an address back replaces the minted one', async () => {
    answer = json(200, { ilpAddress: 'test.das.node1.seg1.tok123' });
    assert.equal(await exchange()(request), 'test.das.node1.seg1.tok123');
  });

  test('"not mine" (204) leaves the minted address, without a warning', async () => {
    answer = (res) => res.writeHead(204).end();
    const { logger, lines } = warnings();
    assert.equal(await exchange(logger)(request), MINTED);
    assert.deepEqual(lines, []);
  });

  test('"unavailable" (503) leaves the minted address, logged at info rather than as a warning', async () => {
    answer = (res) => res.writeHead(503).end();
    const { logger, lines, infos } = warnings();
    assert.equal(await exchange(logger)(request), MINTED);
    assert.deepEqual(lines, []);
    assert.equal(infos.length, 1);
    assert.match(infos[0]!, /503/);
  });

  for (const status of [500, 401, 400]) {
    test(`HTTP ${status} leaves the minted address, with a warning`, async () => {
      answer = (res) => {
        res.writeHead(status);
        res.end('no');
      };
      const { logger, lines } = warnings();
      assert.equal(await exchange(logger)(request), MINTED);
      assert.equal(lines.length, 1);
      assert.match(lines[0]!, new RegExp(`HTTP ${status}`));
      assert.ok(!lines[0]!.includes(TOKEN));
    });
  }

  test('a redirect is not followed: it fails, and leaves the minted address', async () => {
    answer = (res) => {
      res.writeHead(302, { location: url });
      res.end();
    };
    const { logger, lines } = warnings();
    assert.equal(await exchange(logger)(request), MINTED);
    // Only the first request arrived: the redirect wasn't followed.
    assert.equal(received.length, 1);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /address exchange failed/);
    assert.ok(!lines[0]!.includes(TOKEN));
  });

  for (const [name, body] of [
    ['no address', {}],
    ['an address that is not a string', { ilpAddress: 7 }],
    ['an invalid ILP address', { ilpAddress: 'not an address' }],
    ['another token', { ilpAddress: 'test.das.node1.seg1.other' }],
    ['null', null]
  ] as const) {
    test(`a 200 with ${name} leaves the minted address`, async () => {
      answer = json(200, body);
      assert.equal(await exchange()(request), MINTED);
    });
  }

  test('a 200 whose body is not JSON leaves the minted address', async () => {
    answer = (res) => res.writeHead(200).end('{nope');
    assert.equal(await exchange()(request), MINTED);
  });

  test('no answer within the timeout leaves the minted address', async () => {
    answer = () => {
      // Never answers.
    };
    const { logger, lines } = warnings();
    const started = Date.now();
    assert.equal(await exchange(logger, 200)(request), MINTED);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 150 && elapsed < 2_000, `${elapsed} ms`);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /TimeoutError/);
  });

  test('no connection leaves the minted address', async () => {
    const closed = createAddressExchange(
      { url: 'http://127.0.0.1:1/', token: TOKEN, timeoutMs: 1_000 },
      new NullLogger()
    );
    assert.equal(await closed(request), MINTED);
  });
});

describe('addressExchangeConfig', () => {
  test('is off without ADDRESS_EXCHANGE_URL, or with it empty', () => {
    assert.equal(addressExchangeConfig({}), null);
    assert.equal(
      addressExchangeConfig({
        ADDRESS_EXCHANGE_URL: '',
        ADDRESS_EXCHANGE_TOKEN: 't'
      }),
      null
    );
  });

  test('takes the URL, the token and the default timeout', () => {
    assert.deepEqual(
      addressExchangeConfig({
        ADDRESS_EXCHANGE_URL: 'http://gateway:8081/v1/address-exchange',
        ADDRESS_EXCHANGE_TOKEN: 't'
      }),
      {
        url: 'http://gateway:8081/v1/address-exchange',
        token: 't',
        timeoutMs: DEFAULT_ADDRESS_EXCHANGE_TIMEOUT_MS
      }
    );
  });

  test('takes a timeout', () => {
    const config = addressExchangeConfig({
      ADDRESS_EXCHANGE_URL: 'https://gateway/v1/address-exchange',
      ADDRESS_EXCHANGE_TOKEN: 't',
      ADDRESS_EXCHANGE_TIMEOUT_MS: '1500'
    });
    assert.equal(config?.timeoutMs, 1500);
  });

  for (const [name, env, message] of [
    [
      'an invalid URL',
      { ADDRESS_EXCHANGE_URL: 'not a url' },
      /not a valid URL/
    ],
    [
      'a URL that is not http',
      { ADDRESS_EXCHANGE_URL: 'ftp://gateway/' },
      /http or https/
    ],
    [
      'no token',
      { ADDRESS_EXCHANGE_URL: 'http://gateway/' },
      /ADDRESS_EXCHANGE_TOKEN is required/
    ],
    [
      'a timeout of 0',
      {
        ADDRESS_EXCHANGE_URL: 'http://gateway/',
        ADDRESS_EXCHANGE_TOKEN: 't',
        ADDRESS_EXCHANGE_TIMEOUT_MS: '0'
      },
      /positive whole number/
    ],
    [
      'a timeout that is not a number',
      {
        ADDRESS_EXCHANGE_URL: 'http://gateway/',
        ADDRESS_EXCHANGE_TOKEN: 't',
        ADDRESS_EXCHANGE_TIMEOUT_MS: '2s'
      },
      /positive whole number/
    ]
  ] as const) {
    test(`refuses ${name}`, () => {
      assert.throws(() => addressExchangeConfig(env), message);
    });
  }
});
