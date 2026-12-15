import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PalClient,
  PalClientDuplicateWalletAddressPasskeyError,
  PalClientInvalidWalletAddressPasskeyError,
  PalClientWalletAddressNotFoundError,
  PalClientWalletAddressPasskeyAlreadyRevokedError,
  PalClientWalletAddressPasskeyNotFoundError
} from 'pal-client-lib';
import { walletAddressRoutes } from '../../src/routes/wallet-addresses.js';
import { createTestApp } from './helpers.js';

function palClient(overrides: Partial<PalClient> = {}): PalClient {
  return {
    createWalletAddress: async () => ({
      id: 'wa-1',
      domain: null,
      pathName: 'alice',
      publicName: 'Alice',
      assetCode: 'USD',
      assetScale: 2,
      isActive: true
    }),
    ...overrides
  } as unknown as PalClient;
}

async function appFor(client: PalClient = palClient()) {
  const app = createTestApp();
  await app.register(walletAddressRoutes, {
    palClient: client,
    openPaymentsUrl: 'https://op.example'
  });
  return app;
}

test('POST /wallet-addresses creates with pathName and returns the OP resource server URL', async () => {
  let created: { domain: unknown; pathName: unknown } | undefined;
  const app = await appFor(
    palClient({
      createWalletAddress: async (domain, pathName) => {
        created = { domain, pathName };
        return {
          id: 'wa-1',
          domain,
          pathName,
          publicName: 'Alice',
          assetCode: 'USD',
          assetScale: 2,
          isActive: true
        };
      }
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'POST',
    url: '/wallet-addresses',
    payload: {
      pathName: 'alice',
      publicName: 'Alice',
      assetCode: 'USD'
    }
  });

  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.json(), {
    id: 'wa-1',
    address: 'https://op.example/alice'
  });
  assert.deepEqual(created, { domain: null, pathName: 'alice' });
});

test('POST /wallet-addresses rejects a full URL pathName', async () => {
  const app = await appFor();
  const response = await app.inject({
    method: 'POST',
    url: '/wallet-addresses',
    payload: {
      pathName: 'https://wallet.com/alice',
      publicName: 'Alice',
      assetCode: 'USD'
    }
  });

  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /pathName/);
});

test('POST /wallet-addresses validates required fields', async () => {
  let called = false;
  const app = await appFor(
    palClient({
      createWalletAddress: async () => {
        called = true;
        throw new Error('should not be called');
      }
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'POST',
    url: '/wallet-addresses',
    payload: {
      pathName: 'alice',
      publicName: 'Alice'
    }
  });

  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /assetCode/);
  assert.equal(called, false);
});

test('POST /wallet-addresses rejects a pathName that contains a slash', async () => {
  const app = await appFor();
  const response = await app.inject({
    method: 'POST',
    url: '/wallet-addresses',
    payload: {
      pathName: 'wallet.com/alice',
      publicName: 'Alice',
      assetCode: 'USD'
    }
  });

  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /pathName/);
});

test('POST /wallet-addresses/:id/keys registers a valid JWK', async () => {
  let registered:
    | {
        walletAddressId: string;
        key: Parameters<PalClient['addWalletAddressKey']>[1];
      }
    | undefined;
  const app = await appFor(
    palClient({
      addWalletAddressKey: async (walletAddressId, key) => {
        registered = { walletAddressId, key };
        return 'key-record-1';
      }
    } as Partial<PalClient>)
  );
  const key = {
    kid: 'key-1',
    alg: 'EdDSA' as const,
    use: 'sig' as const,
    kty: 'OKP' as const,
    crv: 'Ed25519' as const,
    x: 'public_key'
  };

  const response = await app.inject({
    method: 'POST',
    url: '/wallet-addresses/wallet-1/keys',
    payload: key
  });

  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.json(), { id: 'key-record-1' });
  assert.deepEqual(registered, {
    walletAddressId: 'wallet-1',
    key
  });
});

test('POST /wallet-addresses/:id/keys validates the JWK', async () => {
  const app = await appFor();

  const response = await app.inject({
    method: 'POST',
    url: '/wallet-addresses/wallet-1/keys',
    payload: {
      kid: 'key-1',
      alg: 'RS256',
      kty: 'OKP',
      crv: 'Ed25519',
      x: 'public_key'
    }
  });

  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /alg/);
});

const PASSKEY = {
  credentialId: 'Y3JlZGVudGlhbC0x',
  publicKey: 'pQECAyYgASFYIBX0Gc4l-Lw8dGS8QfqF1Y0kSvEt9Q8q7t7xQyQZPZbq',
  rpId: 'wallet.example',
  transports: ['internal', 'hybrid']
};

test('POST /wallet-addresses/:id/passkeys registers a passkey', async () => {
  let registered: unknown;
  const app = await appFor(
    palClient({
      addWalletAddressPasskey: async (walletAddressId, passkey) => {
        registered = { walletAddressId, passkey };
      }
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'POST',
    url: '/wallet-addresses/wallet-1/passkeys',
    payload: PASSKEY
  });

  assert.equal(response.statusCode, 201);
  assert.equal(response.body, '');
  assert.deepEqual(registered, {
    walletAddressId: 'wallet-1',
    passkey: PASSKEY
  });
});

test('POST /wallet-addresses/:id/passkeys validates the body', async () => {
  const app = await appFor();
  const invalid = [
    { ...PASSKEY, credentialId: 'not+base64url/' },
    { ...PASSKEY, credentialId: 'a'.repeat(1365) },
    { ...PASSKEY, publicKey: 'has=padding' },
    { ...PASSKEY, rpId: '' },
    { ...PASSKEY, transports: 'internal' },
    { ...PASSKEY, counter: 1 },
    { credentialId: PASSKEY.credentialId, rpId: PASSKEY.rpId }
  ];

  for (const payload of invalid) {
    const response = await app.inject({
      method: 'POST',
      url: '/wallet-addresses/wallet-1/passkeys',
      payload
    });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
  }
});

test('POST /wallet-addresses/:id/passkeys returns 400 when the service rejects the passkey', async () => {
  const app = await appFor(
    palClient({
      addWalletAddressPasskey: async () => {
        throw new PalClientInvalidWalletAddressPasskeyError('invalid passkey');
      }
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'POST',
    url: '/wallet-addresses/wallet-1/passkeys',
    payload: PASSKEY
  });

  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error, 'invalid passkey');
});

test('POST /wallet-addresses/:id/passkeys returns 404 for an unknown wallet address', async () => {
  const app = await appFor(
    palClient({
      addWalletAddressPasskey: async () => {
        throw new PalClientWalletAddressNotFoundError('not found');
      }
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'POST',
    url: '/wallet-addresses/missing/passkeys',
    payload: PASSKEY
  });

  assert.equal(response.statusCode, 404);
});

test('POST /wallet-addresses/:id/passkeys returns 409 for a duplicate credential', async () => {
  const app = await appFor(
    palClient({
      addWalletAddressPasskey: async () => {
        throw new PalClientDuplicateWalletAddressPasskeyError('duplicate');
      }
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'POST',
    url: '/wallet-addresses/wallet-1/passkeys',
    payload: PASSKEY
  });

  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error, 'duplicate');
});

test('POST /wallet-addresses/:id/passkeys/:credentialId/revoke revokes the passkey', async () => {
  let revoked: unknown;
  const app = await appFor(
    palClient({
      revokeWalletAddressPasskey: async (walletAddressId, credentialId) => {
        revoked = { walletAddressId, credentialId };
      }
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'POST',
    url: `/wallet-addresses/wallet-1/passkeys/${encodeURIComponent('abc_-123')}/revoke`
  });

  assert.equal(response.statusCode, 204);
  assert.deepEqual(revoked, {
    walletAddressId: 'wallet-1',
    credentialId: 'abc_-123'
  });
});

test('POST /wallet-addresses/:id/passkeys/:credentialId/revoke accepts the longest credentialId', async () => {
  const credentialId = 'a'.repeat(1364);
  let revoked: unknown;
  const app = await appFor(
    palClient({
      revokeWalletAddressPasskey: async (_walletAddressId, id) => {
        revoked = id;
      }
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'POST',
    url: `/wallet-addresses/wallet-1/passkeys/${credentialId}/revoke`
  });

  assert.equal(response.statusCode, 204);
  assert.equal(revoked, credentialId);
});

test('POST /wallet-addresses/:id/passkeys/:credentialId/revoke returns 404 for an unknown passkey', async () => {
  const app = await appFor(
    palClient({
      revokeWalletAddressPasskey: async () => {
        throw new PalClientWalletAddressPasskeyNotFoundError('not found');
      }
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'POST',
    url: '/wallet-addresses/wallet-1/passkeys/missing/revoke'
  });

  assert.equal(response.statusCode, 404);
});

test('POST /wallet-addresses/:id/passkeys/:credentialId/revoke returns 409 for a revoked passkey', async () => {
  const app = await appFor(
    palClient({
      revokeWalletAddressPasskey: async () => {
        throw new PalClientWalletAddressPasskeyAlreadyRevokedError(
          'already revoked'
        );
      }
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'POST',
    url: '/wallet-addresses/wallet-1/passkeys/abc/revoke'
  });

  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error, 'already revoked');
});

test('POST /wallet-addresses/:id/passkeys/:credentialId/revoke validates the credentialId', async () => {
  let called = false;
  const app = await appFor(
    palClient({
      revokeWalletAddressPasskey: async () => {
        called = true;
      }
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'POST',
    url: `/wallet-addresses/wallet-1/passkeys/${encodeURIComponent('not+base64url=')}/revoke`
  });

  assert.equal(response.statusCode, 400);
  assert.equal(called, false);
});

test('GET /wallet-addresses/:id/passkeys lists passkeys', async () => {
  const revokedAt = new Date('2026-01-02T03:04:05.000Z');
  const app = await appFor(
    palClient({
      getWalletAddressPasskeys: async (walletAddressId) => [
        { walletAddressId, ...PASSKEY, revoked: false },
        {
          walletAddressId,
          credentialId: 'b3RoZXI',
          publicKey: PASSKEY.publicKey,
          rpId: PASSKEY.rpId,
          revoked: true,
          revokedAt
        }
      ]
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'GET',
    url: '/wallet-addresses/wallet-1/passkeys'
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    passkeys: [
      { ...PASSKEY, revoked: false },
      {
        credentialId: 'b3RoZXI',
        publicKey: PASSKEY.publicKey,
        rpId: PASSKEY.rpId,
        revoked: true,
        revokedAt: revokedAt.toISOString()
      }
    ]
  });
});

test('GET /wallet-addresses/:id/passkeys returns 404 for an unknown wallet address', async () => {
  const app = await appFor(
    palClient({
      getWalletAddressPasskeys: async () => {
        throw new PalClientWalletAddressNotFoundError('not found');
      }
    } as Partial<PalClient>)
  );

  const response = await app.inject({
    method: 'GET',
    url: '/wallet-addresses/missing/passkeys'
  });

  assert.equal(response.statusCode, 404);
});
