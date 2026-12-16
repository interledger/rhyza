'use strict';

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  IncomingPaymentWithPaymentMethods,
  OpenPaymentsClientError
} from '@interledger/open-payments';
import { GrantedIncomingPaymentReader } from '../../src/granted-incoming-payment-reader';

const AUTH = 'https://auth.wallet.example/';
const URL = 'https://wallet.example/incoming-payments/ip-1';
const PAYMENT = { id: URL } as IncomingPaymentWithPaymentMethods;

type Client = ConstructorParameters<typeof GrantedIncomingPaymentReader>[0];
type GrantAnswer = Awaited<ReturnType<Client['grant']['request']>>;

function grantAnswer(value: string, expiresIn?: number): GrantAnswer {
  return {
    access_token: {
      value,
      manage: `${AUTH}token/${value}`,
      ...(expiresIn === undefined ? {} : { expires_in: expiresIn }),
      access: [{ type: 'incoming-payment', actions: ['read-all'] }]
    },
    continue: { access_token: { value: 'c' }, uri: `${AUTH}continue/1` }
  };
}

function clientError(status: number): OpenPaymentsClientError {
  return new OpenPaymentsClientError('refused', {
    description: 'refused',
    status
  });
}

/** Grants tokens t1, t2, … and records every call. */
function fakeClient(
  opts: {
    expiresIn?: number | null;
    onGrant?: (call: number) => GrantAnswer | undefined;
    onGet?: (call: number) => void;
  } = {}
) {
  const grants: { url: string; body: unknown }[] = [];
  const gets: { url: string; accessToken: string }[] = [];
  const expiresIn =
    opts.expiresIn === null ? undefined : (opts.expiresIn ?? 3600);
  const client: Client = {
    grant: {
      request: (async (target: { url: string }, body: unknown) => {
        grants.push({ url: target.url, body });
        return (
          opts.onGrant?.(grants.length) ??
          grantAnswer(`t${grants.length}`, expiresIn)
        );
      }) as Client['grant']['request']
    },
    incomingPayment: {
      get: async (args) => {
        gets.push(args);
        opts.onGet?.(gets.length);
        return PAYMENT;
      }
    }
  };
  return { client, grants, gets };
}

describe('GrantedIncomingPaymentReader.read', () => {
  test('asks for a read-all grant and reads with its token', async () => {
    const { client, grants, gets } = fakeClient();

    const payment = await new GrantedIncomingPaymentReader(client).read(
      URL,
      AUTH
    );

    assert.equal(payment, PAYMENT);
    assert.deepEqual(grants, [
      {
        url: AUTH,
        body: {
          access_token: {
            access: [{ type: 'incoming-payment', actions: ['read-all'] }]
          }
        }
      }
    ]);
    assert.deepEqual(gets, [{ url: URL, accessToken: 't1' }]);
  });

  test('reuses the token for another payment on the same servers', async () => {
    const { client, grants, gets } = fakeClient();
    const reader = new GrantedIncomingPaymentReader(client);

    await reader.read(URL, AUTH);
    await reader.read('https://wallet.example/incoming-payments/ip-2', AUTH);

    assert.equal(grants.length, 1);
    assert.deepEqual(
      gets.map((call) => call.accessToken),
      ['t1', 't1']
    );
  });

  test('asks each auth server for its own grant', async () => {
    const { client, grants } = fakeClient();
    const reader = new GrantedIncomingPaymentReader(client);

    await reader.read(URL, AUTH);
    await reader.read(URL, 'https://auth.other.example/');

    assert.deepEqual(
      grants.map((call) => call.url),
      [AUTH, 'https://auth.other.example/']
    );
  });

  test('makes one grant request for reads at the same time', async () => {
    const { client, grants, gets } = fakeClient();
    const reader = new GrantedIncomingPaymentReader(client);

    await Promise.all([reader.read(URL, AUTH), reader.read(URL, AUTH)]);

    assert.equal(grants.length, 1);
    assert.equal(gets.length, 2);
  });

  test('gets a new grant 30 seconds before the token expires', async () => {
    const { client, grants } = fakeClient();
    let now = 0;
    const reader = new GrantedIncomingPaymentReader(client, () => now);

    await reader.read(URL, AUTH);
    now = 3_569_000;
    await reader.read(URL, AUTH);
    assert.equal(grants.length, 1);

    now = 3_570_000;
    await reader.read(URL, AUTH);
    assert.equal(grants.length, 2);
  });

  test('keeps a token that has no expiry', async () => {
    const { client, grants } = fakeClient({ expiresIn: null });
    let now = 0;
    const reader = new GrantedIncomingPaymentReader(client, () => now);

    await reader.read(URL, AUTH);
    now = 24 * 60 * 60 * 1000;
    await reader.read(URL, AUTH);

    assert.equal(grants.length, 1);
  });

  for (const status of [401, 403]) {
    test(`replaces a kept token once when it is refused with ${status}`, async () => {
      const { client, grants, gets } = fakeClient({
        onGet: (call) => {
          if (call === 2) throw clientError(status);
        }
      });
      const reader = new GrantedIncomingPaymentReader(client);

      await reader.read(URL, AUTH);
      assert.equal(await reader.read(URL, AUTH), PAYMENT);

      assert.equal(grants.length, 2);
      assert.deepEqual(
        gets.map((call) => call.accessToken),
        ['t1', 't1', 't2']
      );
    });
  }

  test('shares the new grant between reads whose token was refused', async () => {
    const { client, grants } = fakeClient({
      onGet: (call) => {
        if (call === 2 || call === 3) throw clientError(401);
      }
    });
    const reader = new GrantedIncomingPaymentReader(client);

    await reader.read(URL, AUTH);
    await Promise.all([reader.read(URL, AUTH), reader.read(URL, AUTH)]);

    assert.equal(grants.length, 2);
  });

  test('does not ask for another grant when a new token is refused', async () => {
    const { client, grants, gets } = fakeClient({
      onGet: () => {
        throw clientError(401);
      }
    });

    await assert.rejects(
      new GrantedIncomingPaymentReader(client).read(URL, AUTH),
      /status 401/
    );
    assert.equal(grants.length, 1);
    assert.equal(gets.length, 1);
  });

  test('keeps the tokens of two resource servers apart', async () => {
    const { client, grants, gets } = fakeClient({
      onGet: (call) => {
        if (call === 2) throw clientError(401);
      }
    });
    const reader = new GrantedIncomingPaymentReader(client);

    await reader.read(URL, AUTH);
    // Another server names the same auth server, and refuses the token.
    await assert.rejects(reader.read('https://other.example/ip', AUTH));
    await reader.read(URL, AUTH);

    assert.equal(grants.length, 2);
    assert.deepEqual(
      gets.map((call) => call.accessToken),
      ['t1', 't2', 't1']
    );
  });

  test('gives up on a grant request without an answer, and asks again', async () => {
    const { client, grants } = fakeClient({
      onGrant: (call) =>
        call === 1
          ? (new Promise(() => undefined) as unknown as GrantAnswer)
          : undefined
    });
    const reader = new GrantedIncomingPaymentReader(client, Date.now, 20);

    await assert.rejects(reader.read(URL, AUTH), /no answer within 20 ms/);
    assert.equal(await reader.read(URL, AUTH), PAYMENT);
    assert.equal(grants.length, 2);
  });

  test('gives up on a read without an answer', async () => {
    const { client } = fakeClient();
    client.incomingPayment.get = () => new Promise(() => undefined);

    await assert.rejects(
      new GrantedIncomingPaymentReader(client, Date.now, 20).read(URL, AUTH),
      /no answer within 20 ms/
    );
  });

  test('counts the expiry from the request, not the answer', async () => {
    let now = 0;
    const { client, grants } = fakeClient({
      onGrant: () => {
        now += 5_000;
        return undefined;
      }
    });
    const reader = new GrantedIncomingPaymentReader(client, () => now);

    await reader.read(URL, AUTH);
    now = 3_570_000;
    await reader.read(URL, AUTH);

    assert.equal(grants.length, 2);
  });

  test('forgets the oldest token when it keeps 1000', async () => {
    const { client, grants } = fakeClient({ expiresIn: null });
    const reader = new GrantedIncomingPaymentReader(client);
    for (let i = 0; i < 1001; i++) {
      await reader.read(URL, `https://auth-${i}.example/`);
    }

    await reader.read(URL, 'https://auth-1000.example/');
    assert.equal(grants.length, 1001);
    await reader.read(URL, 'https://auth-0.example/');
    assert.equal(grants.length, 1002);
  });

  test('says which step failed, where and how, without the remote text', async () => {
    const refusal = new OpenPaymentsClientError('refused', {
      description: 'your token is t1',
      status: 400,
      code: 'invalid_client'
    });
    const noGrant = fakeClient({
      onGrant: () => {
        throw refusal;
      }
    });
    const noRead = fakeClient({
      onGet: () => {
        throw refusal;
      }
    });

    await assert.rejects(
      new GrantedIncomingPaymentReader(noGrant.client).read(URL, AUTH),
      {
        message: `Grant request to https://auth.wallet.example failed: status 400 (invalid_client)`,
        cause: refusal
      }
    );
    await assert.rejects(
      new GrantedIncomingPaymentReader(noRead.client).read(URL, AUTH),
      {
        message: `Granted read of ${URL} failed: status 400 (invalid_client)`,
        cause: refusal
      }
    );
  });

  test('leaves out the text of an error without a status', async () => {
    const { client } = fakeClient({
      onGet: () => {
        throw new OpenPaymentsClientError('failed', {
          description: `Unexpected token 't', "t1" is not valid JSON`
        });
      }
    });

    await assert.rejects(
      new GrantedIncomingPaymentReader(client).read(URL, AUTH),
      { message: `Granted read of ${URL} failed: no usable answer` }
    );
  });

  test('leaves out a code that is not a plain word', async () => {
    const { client } = fakeClient({
      onGet: () => {
        throw new OpenPaymentsClientError('refused', {
          description: 'd',
          status: 500,
          code: 'token t1'
        });
      }
    });

    await assert.rejects(
      new GrantedIncomingPaymentReader(client).read(URL, AUTH),
      { message: `Granted read of ${URL} failed: status 500` }
    );
  });

  test('keeps the token and does not retry after other failures', async () => {
    const { client, grants, gets } = fakeClient({
      onGet: (call) => {
        if (call === 2) throw clientError(404);
      }
    });
    const reader = new GrantedIncomingPaymentReader(client);

    await reader.read(URL, AUTH);
    await assert.rejects(reader.read(URL, AUTH), /status 404/);
    assert.equal(gets.length, 2);

    await reader.read(URL, AUTH);
    assert.equal(grants.length, 1);
  });

  test('forgets a replacement token that is refused too', async () => {
    const { client, gets } = fakeClient({
      onGet: (call) => {
        if (call === 2 || call === 3) throw clientError(401);
      }
    });
    const reader = new GrantedIncomingPaymentReader(client);

    await reader.read(URL, AUTH);
    await assert.rejects(reader.read(URL, AUTH), /status 401/);
    await reader.read(URL, AUTH);

    assert.deepEqual(
      gets.map((call) => call.accessToken),
      ['t1', 't1', 't2', 't3']
    );
  });

  test('gets a new token after an answer that the client fails on', async () => {
    const { client, grants } = fakeClient({
      onGet: (call) => {
        if (call === 2) throw new TypeError('Cannot read t1 of null');
      }
    });
    const reader = new GrantedIncomingPaymentReader(client);

    await reader.read(URL, AUTH);
    await assert.rejects(reader.read(URL, AUTH), {
      message: `Granted read of ${URL} failed: no usable answer`
    });
    await reader.read(URL, AUTH);

    assert.equal(grants.length, 2);
  });

  test('keeps the token after a read without an answer', async () => {
    const { client, grants } = fakeClient();
    const { get } = client.incomingPayment;
    const reader = new GrantedIncomingPaymentReader(client, Date.now, 20);

    await reader.read(URL, AUTH);
    client.incomingPayment.get = () => new Promise(() => undefined);
    await assert.rejects(reader.read(URL, AUTH), /no answer within 20 ms/);
    client.incomingPayment.get = get;
    await reader.read(URL, AUTH);

    assert.equal(grants.length, 1);
  });

  test('replaces a refused token whose error code is not text', async () => {
    const refusal = new OpenPaymentsClientError('refused', {
      description: 'd',
      status: 401,
      code: { toString: 1 } as unknown as string
    });
    const { client, grants } = fakeClient({
      onGet: (call) => {
        if (call === 2) throw refusal;
      }
    });
    const reader = new GrantedIncomingPaymentReader(client);

    await reader.read(URL, AUTH);
    assert.equal(await reader.read(URL, AUTH), PAYMENT);

    assert.equal(grants.length, 2);
  });

  test('keeps the new token when the old one is refused late', async () => {
    const { client, grants, gets } = fakeClient();
    let refuseLate: () => void = () => undefined;
    client.incomingPayment.get = async (args) => {
      gets.push(args);
      if (gets.length === 2) {
        await new Promise<void>((resolve) => (refuseLate = resolve));
        throw clientError(401);
      }
      if (gets.length === 3) throw clientError(401);
      return PAYMENT;
    };
    const reader = new GrantedIncomingPaymentReader(client);

    await reader.read(URL, AUTH);
    const late = reader.read(URL, AUTH);
    await reader.read(URL, AUTH);
    refuseLate();
    await late;

    assert.equal(grants.length, 2);
  });

  test('says when an answer is not valid, without its text', async () => {
    const { client } = fakeClient({
      onGet: () => {
        throw new OpenPaymentsClientError('invalid', {
          description: 'd',
          status: 200,
          validationErrors: ['t1 is wrong']
        });
      }
    });

    await assert.rejects(
      new GrantedIncomingPaymentReader(client).read(URL, AUTH),
      {
        message: `Granted read of ${URL} failed: the answer is not valid Open Payments`
      }
    );
  });

  test('leaves no timer behind', async () => {
    const timers = () =>
      process.getActiveResourcesInfo().filter((name) => name === 'Timeout')
        .length;
    const { client } = fakeClient();
    const before = timers();

    await new GrantedIncomingPaymentReader(client).read(URL, AUTH);

    assert.equal(timers(), before);
  });

  test('refuses a grant with an empty token', async () => {
    const { client, gets } = fakeClient({ onGrant: () => grantAnswer('') });

    await assert.rejects(
      new GrantedIncomingPaymentReader(client).read(URL, AUTH),
      /has an empty token/
    );
    assert.equal(gets.length, 0);
  });

  test('fails when the grant needs interaction', async () => {
    const { client, gets } = fakeClient({
      onGrant: () => ({
        interact: { redirect: `${AUTH}interact/1`, finish: 'f' },
        continue: { access_token: { value: 'c' }, uri: `${AUTH}continue/1` }
      })
    });

    await assert.rejects(
      new GrantedIncomingPaymentReader(client).read(URL, AUTH),
      /requires interaction/
    );
    assert.equal(gets.length, 0);
  });

  test('asks again after a failed grant request', async () => {
    const { client, grants } = fakeClient({
      onGrant: (call) => {
        if (call === 1) throw clientError(400);
        return undefined;
      }
    });
    const reader = new GrantedIncomingPaymentReader(client);

    await assert.rejects(reader.read(URL, AUTH), /status 400/);
    assert.equal(await reader.read(URL, AUTH), PAYMENT);
    assert.equal(grants.length, 2);
  });
});
