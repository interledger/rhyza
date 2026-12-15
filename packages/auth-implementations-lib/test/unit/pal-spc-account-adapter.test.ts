import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { NullLogger } from 'common-types-lib';
import { PalClient } from 'pal-client-lib';
import { PalSpcAccountAdapter } from '../../src';

const ALICE = 'https://wallet.example/alice';

function setup(overrides: object = {}) {
  const lookups: unknown[][] = [];
  const palClient = {
    resolveWalletAddressByAlias: async (...args: unknown[]) => {
      lookups.push(args);
      return { id: 'wallet-1', publicName: 'Alice', isActive: true };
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
    adapter: new PalSpcAccountAdapter(palClient, new NullLogger()),
    lookups
  };
}

describe('PalSpcAccountAdapter', () => {
  test('returns the public name and the passkeys that are not revoked', async () => {
    const { adapter, lookups } = setup();

    assert.deepEqual(await adapter.getSpcAccount(ALICE), {
      displayName: 'Alice',
      passkeys: [
        { credentialId: 'cred-1', rpId: 'wallet.example', publicKey: 'a2V5' }
      ]
    });
    assert.deepEqual(lookups, [[null, 'alice']]);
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
