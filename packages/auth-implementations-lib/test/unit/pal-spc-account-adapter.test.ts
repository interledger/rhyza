import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { NullLogger } from 'common-types-lib';
import { PalClient } from 'pal-client-lib';
import { PaymentsClient } from 'payments-client-lib';
import { PalSpcAccountAdapter } from '../../src';

const ALICE = 'https://wallet.example/alice';

function setup(overrides: object = {}, getPaymentIntent?: () => never) {
  const lookups: unknown[][] = [];
  const paymentIds: string[] = [];
  const paymentsClient = {
    getPaymentIntent:
      getPaymentIntent ??
      (async (id: string) => {
        paymentIds.push(id);
        return { receiverWalletAddress: 'https://wallet.example/bob' };
      })
  } as unknown as PaymentsClient;
  const palClient = {
    resolveWalletAddressByAlias: async (...args: unknown[]) => {
      lookups.push(args);
      return {
        id: 'wallet-1',
        publicName: 'Alice',
        assetCode: 'USD',
        isActive: true
      };
    },
    getWalletAddressPasskeys: async () => [
      {
        credentialId: 'cred-1',
        rpId: 'wallet.example',
        publicKey: 'a2V5',
        revoked: false
      },
      {
        credentialId: 'cred-2',
        rpId: 'wallet.example',
        publicKey: 'a2V5',
        revoked: true
      }
    ],
    ...overrides
  } as unknown as PalClient;
  return {
    adapter: new PalSpcAccountAdapter(
      palClient,
      paymentsClient,
      'https://wallet.example/',
      new NullLogger()
    ),
    lookups,
    paymentIds
  };
}

describe('PalSpcAccountAdapter', () => {
  test('returns the public name and the passkeys that are not revoked', async () => {
    const { adapter, lookups } = setup();

    assert.deepEqual(await adapter.getSpcAccount(ALICE), {
      displayName: 'Alice',
      assetCode: 'USD',
      passkeys: [
        { credentialId: 'cred-1', rpId: 'wallet.example', publicKey: 'a2V5' }
      ]
    });
    assert.deepEqual(lookups, [[null, 'alice']]);
  });

  test('does not offer SPC for a wallet address on another host', async () => {
    const { adapter, lookups } = setup();

    assert.equal(
      await adapter.getSpcAccount('https://custom.example/alice'),
      undefined
    );
    assert.deepEqual(lookups, []);
  });

  test('returns the name of the wallet address that a receiver pays into', async () => {
    const { adapter, lookups, paymentIds } = setup({
      resolveWalletAddressByAlias: async (...args: unknown[]) => {
        lookups.push(args);
        return { id: 'wallet-2', publicName: 'Bob', isActive: true };
      }
    });

    const name = await adapter.getPayeeName(
      'https://wallet.example/incoming-payments/payment-1'
    );

    assert.equal(name, 'Bob');
    assert.deepEqual(paymentIds, ['payment-1']);
    assert.deepEqual(lookups, [[null, 'bob']]);
  });

  test('does not know the payee of a receiver on another server', async () => {
    const { adapter, paymentIds } = setup();

    for (const receiver of [
      'https://other.example/incoming-payments/payment-1',
      'https://wallet.example.evil.example/incoming-payments/payment-1'
    ]) {
      assert.equal(await adapter.getPayeeName(receiver), undefined);
    }
    assert.deepEqual(paymentIds, []);
  });

  test('does not know the payee when the payment cannot be looked up', async () => {
    const { adapter } = setup({}, () => {
      throw new Error('not found');
    });

    assert.equal(
      await adapter.getPayeeName(
        'https://wallet.example/incoming-payments/payment-1'
      ),
      undefined
    );
  });

  const unavailable: [string, object][] = [
    ['is unknown', { resolveWalletAddressByAlias: async () => null }],
    [
      'is inactive',
      { resolveWalletAddressByAlias: async () => ({ isActive: false }) }
    ],
    [
      'cannot be looked up',
      {
        getWalletAddressPasskeys: async () => {
          throw new Error('PAL is down');
        }
      }
    ]
  ];

  for (const [reason, overrides] of unavailable) {
    test(`returns undefined when the wallet address ${reason}`, async () => {
      const { adapter } = setup(overrides);

      assert.equal(await adapter.getSpcAccount(ALICE), undefined);
    });
  }
});
