'use strict';

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as http from 'node:http';
import {
  createHeaders,
  generateTestKeys
} from '@interledger/http-signature-utils';
import {
  AuthClient,
  AccessItem,
  CreateGrantOptions,
  GrantFinish,
  SubjectId,
  AccessLimits,
  GrantSpentAmountsResult,
  AuthClientUnauthorizedRequestError,
  AuthClientInvalidContinuationError,
  AuthClientInvalidRotationError,
  AuthClientUnknownAccessTokenError,
  AuthClientGrantNotFoundError,
  AuthClientInsufficientGrantError,
  AuthClientInvalidGrantError
} from '../../src/';

describe('Auth Client', () => {
  const AUTH_GRPC_URL = process.env['AUTH_GRPC_URL'] || '0.0.0.0:50054';

  const REQUEST_URL = 'https://auth.example/create';
  const REQUEST_METHOD = 'POST';
  const REQUEST_BODY = '{}';

  async function signedSignatureData(
    privateKey: ReturnType<typeof generateTestKeys>['privateKey'],
    kid: string
  ) {
    const request = {
      url: REQUEST_URL,
      method: REQUEST_METHOD,
      body: REQUEST_BODY,
      headers: {} as Record<string, string>
    };
    const signatureHeaders = await createHeaders({
      request,
      privateKey,
      keyId: kid
    });
    const headers: Record<string, string> = {
      ...request.headers,
      ...signatureHeaders
    };
    return {
      url: REQUEST_URL,
      method: REQUEST_METHOD,
      body: REQUEST_BODY,
      headers: Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [
          key.toLowerCase(),
          value
        ])
      ) as Record<string, string>,
      kid
    };
  }

  function makeAccessItem(
    overrides: {
      type?: string;
      actions?: string[];
      limits?: AccessLimits;
      identifier?: string;
    } = {}
  ): AccessItem {
    return {
      type: 'INCOMING_PAYMENT',
      actions: ['READ'],
      ...overrides
    };
  }

  const WALLET_ADDRESS_HOST = 'http://host.docker.internal:4499';

  let authClient: AuthClient;
  let walletAddressServer: http.Server;
  let currentWalletAddressKey: ReturnType<typeof generateTestKeys>['publicKey'];
  let currentWalletAddressPublicName: string;

  function registerWalletAddress(
    key: ReturnType<typeof generateTestKeys>['publicKey'],
    publicName: string = 'Test Client'
  ): string {
    currentWalletAddressKey = key;
    currentWalletAddressPublicName = publicName;
    return WALLET_ADDRESS_HOST;
  }

  async function createInteractiveGrant(
    keys: ReturnType<typeof generateTestKeys> = generateTestKeys(),
    options: { withFinish?: boolean; withSubjectIdsOnly?: boolean } = {}
  ) {
    const signatureData = await signedSignatureData(
      keys.privateKey,
      keys.publicKey.kid
    );

    const createOptions: CreateGrantOptions = options.withSubjectIdsOnly
      ? {
          subjectIds: [{ format: 'email', id: 'alice@example.com' }],
          start: ['redirect']
        }
      : {
          access: [
            makeAccessItem({ type: 'OUTGOING_PAYMENT', actions: ['CREATE'] })
          ],
          start: ['redirect']
        };

    if (options.withFinish) {
      createOptions.finish = {
        uri: 'https://client.example/finish',
        nonce: 'finish-nonce',
        method: 'redirect'
      };
    }

    return authClient.createGrant(
      registerWalletAddress(keys.publicKey, `Test Client ${randomUUID()}`),
      signatureData,
      createOptions
    );
  }

  before(async () => {
    authClient = new AuthClient(AUTH_GRPC_URL);
    await authClient.init();

    walletAddressServer = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');

      if (req.url === '/jwks.json') {
        res.writeHead(200);
        res.end(JSON.stringify({ keys: [currentWalletAddressKey] }));
        return;
      }

      res.writeHead(200);
      res.end(
        JSON.stringify({
          id: WALLET_ADDRESS_HOST,
          publicName: currentWalletAddressPublicName,
          assetCode: 'USD',
          assetScale: 2,
          authServer: WALLET_ADDRESS_HOST,
          resourceServer: WALLET_ADDRESS_HOST
        })
      );
    });

    await new Promise<void>((resolve) => {
      walletAddressServer.listen(4499, '0.0.0.0', resolve);
    });
  });

  after(async () => {
    await authClient.disconnect();
    await new Promise<void>((resolve, reject) => {
      walletAddressServer.close((error) => (error ? reject(error) : resolve()));
    });
  });

  describe('createGrant', () => {
    test('create non-interactive grant', async () => {
      const keys = generateTestKeys();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      const access = makeAccessItem({
        type: 'INCOMING_PAYMENT',
        actions: ['CREATE']
      });
      const result = await authClient.createGrant(
        JSON.stringify(keys.publicKey),
        signatureData,
        {
          access: [access],
          start: ['redirect']
        }
      );

      assert.ok(result);
      assert.ok(result.accessTokenValue);
      assert.ok(result.accessTokenManagementId);
      assert.ok(result.accessTokenExpiresIn);
      assert.equal(result.interactionNonce, undefined);
      assert.ok(result.continueId);
      assert.ok(result.continueToken);
      assert.deepStrictEqual(result.access, [access]);
    });

    test('create interactive grant', async () => {
      const keys = generateTestKeys();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      const finish: GrantFinish = {
        method: 'REDIRECT',
        uri: 'https://client.example/finish',
        nonce: 'finish-nonce'
      };

      const access = [
        makeAccessItem({
          type: 'OUTGOING_PAYMENT',
          actions: ['CREATE'],
          limits: {
            debitAmount: {
              assetCode: 'USD',
              assetScale: 2,
              value: '100'
            }
          },
          identifier: 'https://wallet.com/alice'
        })
      ];

      const subjectId: SubjectId = {
        format: 'uri',
        id: 'https://wallet.com/alice'
      };

      const result = await authClient.createGrant(
        registerWalletAddress(keys.publicKey, `Test Client ${randomUUID()}`),
        signatureData,
        {
          access,
          subjectIds: [subjectId],
          finish,
          start: ['redirect']
        }
      );

      assert.ok(result);
      assert.ok(result.continueId);
      assert.ok(result.continueToken);
      assert.ok(result.interactionNonce);
      assert.equal(result.continueWaitSeconds, 5);
      assert.equal(result.accessTokenValue, undefined);
      assert.equal(result.accessTokenManagementId, undefined);
      assert.equal(result.accessTokenExpiresIn, undefined);
      assert.deepStrictEqual(result.access, access);
      assert.deepStrictEqual(result.subjectIds, [subjectId]);
    });

    test('invalid signature is rejected', async () => {
      const clientKeys = generateTestKeys();
      const signerKeys = generateTestKeys(); // a different, unrelated key
      const signatureData = await signedSignatureData(
        signerKeys.privateKey,
        clientKeys.publicKey.kid
      );

      try {
        await authClient.createGrant(
          JSON.stringify(clientKeys.publicKey),
          signatureData,
          {
            access: [
              makeAccessItem({ type: 'INCOMING_PAYMENT', actions: ['CREATE'] })
            ],
            start: ['redirect']
          }
        );
        assert.fail('expected error for invalid signature');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });
  });

  describe('rotateToken', () => {
    async function createIssuedGrant({
      useWalletAddress = false
    }: { useWalletAddress?: boolean } = {}) {
      const keys = generateTestKeys();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );
      const access = makeAccessItem({
        type: 'INCOMING_PAYMENT',
        actions: ['READ']
      });
      const client = useWalletAddress
        ? registerWalletAddress(keys.publicKey, `Test Client ${randomUUID()}`)
        : JSON.stringify(keys.publicKey);
      const result = await authClient.createGrant(client, signatureData, {
        access: [access],
        start: ['redirect']
      });
      return {
        keys,
        grantId: result.id,
        tokenValue: result.accessTokenValue,
        managementId: result.accessTokenManagementId
      };
    }

    test('rotates a valid token and returns a new value and managementId', async () => {
      const { keys, grantId, tokenValue, managementId } =
        await createIssuedGrant();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      assert.ok(tokenValue);
      assert.ok(managementId);

      const result = await authClient.rotateToken(
        grantId,
        signatureData,
        tokenValue,
        managementId
      );

      assert.ok(result);
      assert.ok(result.newAccessTokenValue);
      assert.ok(result.newAccessTokenManagementId);
      assert.notEqual(result.newAccessTokenValue, tokenValue);
      assert.notEqual(result.newAccessTokenManagementId, managementId);
      assert.ok(result.newAccessTokenExpiresIn > 0);
    });

    test('rotates a valid token when the client key is hosted at a wallet address', async () => {
      const { keys, grantId, tokenValue, managementId } =
        await createIssuedGrant({ useWalletAddress: true });
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      assert.ok(tokenValue);
      assert.ok(managementId);

      const result = await authClient.rotateToken(
        grantId,
        signatureData,
        tokenValue,
        managementId
      );

      assert.ok(result);
      assert.ok(result.newAccessTokenValue);
      assert.ok(result.newAccessTokenManagementId);
      assert.notEqual(result.newAccessTokenValue, tokenValue);
      assert.notEqual(result.newAccessTokenManagementId, managementId);
      assert.ok(result.newAccessTokenExpiresIn > 0);
    });

    test('rejects rotation with an invalid signature', async () => {
      const { grantId, tokenValue, managementId } = await createIssuedGrant();
      const wrongKeys = generateTestKeys();
      const signatureData = await signedSignatureData(
        wrongKeys.privateKey,
        wrongKeys.publicKey.kid
      );

      assert.ok(tokenValue);
      assert.ok(managementId);

      try {
        await authClient.rotateToken(
          grantId,
          signatureData,
          tokenValue,
          managementId
        );
        assert.fail('expected error for invalid signature');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });

    test('rejects rotation of an unknown token value', async () => {
      const { keys, grantId, managementId } = await createIssuedGrant();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      assert.ok(managementId);

      try {
        await authClient.rotateToken(
          grantId,
          signatureData,
          'unknown-token-value',
          managementId
        );
        assert.fail('expected error for unknown token');
      } catch (e) {
        assert.ok(e instanceof AuthClientUnknownAccessTokenError);
      }
    });

    test('rejects replaying an already-rotated (revoked) token', async () => {
      const { keys, grantId, tokenValue, managementId } =
        await createIssuedGrant();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      assert.ok(tokenValue);
      assert.ok(managementId);

      // First rotation succeeds.
      await authClient.rotateToken(
        grantId,
        signatureData,
        tokenValue,
        managementId
      );

      // Replaying the old token must fail.
      try {
        await authClient.rotateToken(
          grantId,
          await signedSignatureData(keys.privateKey, keys.publicKey.kid),
          tokenValue,
          managementId
        );
        assert.fail('expected error replaying revoked token');
      } catch (e) {
        assert.ok(e instanceof AuthClientInvalidRotationError);
      }
    });
  });

  describe('revokeToken', () => {
    async function createIssuedGrant({
      useWalletAddress = false
    }: { useWalletAddress?: boolean } = {}) {
      const keys = generateTestKeys();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );
      const access = makeAccessItem({
        type: 'INCOMING_PAYMENT',
        actions: ['READ']
      });
      const client = useWalletAddress
        ? registerWalletAddress(keys.publicKey, `Test Client ${randomUUID()}`)
        : JSON.stringify(keys.publicKey);
      const result = await authClient.createGrant(client, signatureData, {
        access: [access],
        start: ['redirect']
      });
      return {
        keys,
        grantId: result.id,
        tokenValue: result.accessTokenValue!,
        managementId: result.accessTokenManagementId!
      };
    }

    test('revokes a valid token', async () => {
      const { keys, grantId, tokenValue, managementId } =
        await createIssuedGrant();
      const access = [
        makeAccessItem({ type: 'INCOMING_PAYMENT', actions: ['READ'] })
      ];

      const before = await authClient.introspectToken(
        grantId,
        await signedSignatureData(keys.privateKey, keys.publicKey.kid),
        tokenValue,
        access
      );
      assert.equal(before.active, true);

      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      const result = await authClient.revokeToken(
        grantId,
        signatureData,
        tokenValue,
        managementId
      );

      assert.ok(result);
      assert.equal(result.id, grantId);

      const after = await authClient.introspectToken(
        grantId,
        await signedSignatureData(keys.privateKey, keys.publicKey.kid),
        tokenValue,
        access
      );
      assert.equal(after.active, false);
    });

    test('revokes a valid token when the client key is hosted at a wallet address', async () => {
      const { keys, grantId, tokenValue, managementId } =
        await createIssuedGrant({ useWalletAddress: true });
      const access = [
        makeAccessItem({ type: 'INCOMING_PAYMENT', actions: ['READ'] })
      ];

      const before = await authClient.introspectToken(
        grantId,
        await signedSignatureData(keys.privateKey, keys.publicKey.kid),
        tokenValue,
        access
      );
      assert.equal(before.active, true);

      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      const result = await authClient.revokeToken(
        grantId,
        signatureData,
        tokenValue,
        managementId
      );

      assert.ok(result);
      assert.equal(result.id, grantId);

      const after = await authClient.introspectToken(
        grantId,
        await signedSignatureData(keys.privateKey, keys.publicKey.kid),
        tokenValue,
        access
      );
      assert.equal(after.active, false);
    });

    test('rejects revocation with an invalid signature', async () => {
      const { grantId, tokenValue, managementId } = await createIssuedGrant();
      const wrongKeys = generateTestKeys();
      const signatureData = await signedSignatureData(
        wrongKeys.privateKey,
        wrongKeys.publicKey.kid
      );

      try {
        await authClient.revokeToken(
          grantId,
          signatureData,
          tokenValue,
          managementId
        );
        assert.fail('expected error for invalid signature');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });

    test('rejects revocation of an unknown token value', async () => {
      const { keys, grantId, managementId } = await createIssuedGrant();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      try {
        await authClient.revokeToken(
          grantId,
          signatureData,
          'unknown-token-value',
          managementId
        );
        assert.fail('expected error for unknown token');
      } catch (e) {
        assert.ok(e instanceof AuthClientUnknownAccessTokenError);
      }
    });

    test('rejects revocation with a mismatched managementId', async () => {
      const { keys, grantId, tokenValue } = await createIssuedGrant();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      try {
        await authClient.revokeToken(
          grantId,
          signatureData,
          tokenValue,
          'wrong-management-id'
        );
        assert.fail('expected error for mismatched managementId');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });
  });

  describe('continueGrant', () => {
    test('continues pending grant and rotates continue token', async () => {
      const keys = generateTestKeys();
      const created = await createInteractiveGrant(keys);

      assert.ok(created.id);
      assert.ok(created.continueId);
      assert.ok(created.continueToken);

      // Continue tokens are inactive until the grant poll window elapses.
      await new Promise((resolve) => setTimeout(resolve, 5_100));

      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      const result = await authClient.continueGrant(
        created.id,
        signatureData,
        created.continueId,
        created.continueToken
      );

      assert.ok(result);
      assert.equal(result.id, created.id);
      assert.ok(result.continueId);
      assert.ok(result.continueToken);
      assert.notEqual(result.continueToken, created.continueToken);
      assert.notEqual(result.continueId, created.continueId);
      assert.equal(result.continueWaitSeconds, 5);
      assert.equal(result.accessTokenValue, undefined);
      assert.equal(result.accessTokenManagementId, undefined);
      assert.equal(result.accessTokenExpiresIn, undefined);
    });

    test('continues a grant with subjectIds and no access without issuing an access token', async () => {
      const keys = generateTestKeys();
      const created = await createInteractiveGrant(keys, {
        withSubjectIdsOnly: true
      });

      const { nonce } = await authClient.startInteraction(created.id);
      await authClient.acceptInteraction(created.id);
      const { interactRef } = await authClient.finishInteraction(
        created.id,
        nonce
      );

      // We must wait at least 5 seconds before continuing grant
      await new Promise((resolve) => setTimeout(resolve, 5_100));

      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      const result = await authClient.continueGrant(
        created.id,
        signatureData,
        created.continueId,
        created.continueToken,
        interactRef
      );

      assert.ok(result);
      assert.equal(result.id, created.id);
      assert.deepStrictEqual(result.access, []);
      assert.deepStrictEqual(result.subjectIds, [
        { format: 'email', id: 'alice@example.com' }
      ]);
      assert.equal(result.accessTokenValue, undefined);
      assert.equal(result.accessTokenManagementId, undefined);
      assert.equal(result.accessTokenExpiresIn, undefined);
    });

    test('rejects continue with invalid continue token', async () => {
      const keys = generateTestKeys();
      const created = await createInteractiveGrant(keys);
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      try {
        await authClient.continueGrant(
          created.id,
          signatureData,
          created.continueId,
          'invalid-continue-token'
        );
        assert.fail('expected error for invalid continue token');
      } catch (e) {
        assert.ok(e instanceof AuthClientInvalidContinuationError);
        assert.equal(e.message, 'Invalid continue token or continue id');
      }
    });

    test('rejects continue with invalid signature', async () => {
      const clientKeys = generateTestKeys();
      const created = await createInteractiveGrant(clientKeys);

      const signerKeys = generateTestKeys();
      const signatureData = await signedSignatureData(
        signerKeys.privateKey,
        clientKeys.publicKey.kid
      );

      try {
        await authClient.continueGrant(
          created.id,
          signatureData,
          created.continueId,
          created.continueToken
        );
        assert.fail('expected error for invalid signature');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });
  });

  describe('revokeGrant', () => {
    test('revokes a continuable grant and clears continue credentials', async () => {
      const keys = generateTestKeys();
      const created = await createInteractiveGrant(keys);
      assert.ok(created.continueId);
      assert.ok(created.continueToken);

      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );
      const result = await authClient.revokeGrant(
        created.id,
        signatureData,
        created.continueId,
        created.continueToken
      );

      assert.ok(result);
      assert.equal(result.id, created.id);

      const grant = await authClient.getGrant(created.id);
      assert.ok(grant);
      assert.equal(grant.state, 'REVOKED');
      assert.ok(!grant.continueToken);
      assert.ok(!grant.continueId);
    });

    test('revokes a non-interactive grant using directed identity', async () => {
      const keys = generateTestKeys();
      const createGrantSignatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );
      const created = await authClient.createGrant(
        JSON.stringify(keys.publicKey),
        createGrantSignatureData,
        {
          access: [
            makeAccessItem({ type: 'INCOMING_PAYMENT', actions: ['READ'] })
          ],
          start: ['redirect']
        }
      );
      assert.ok(created.continueId);
      assert.ok(created.continueToken);

      const revokeGrantSignatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );
      const result = await authClient.revokeGrant(
        created.id,
        revokeGrantSignatureData,
        created.continueId,
        created.continueToken
      );

      assert.ok(result);
      assert.equal(result.id, created.id);

      const grant = await authClient.getGrant(created.id);
      assert.ok(grant);
      assert.equal(grant.state, 'REVOKED');
      assert.ok(!grant.continueToken);
      assert.ok(!grant.continueId);
    });

    test('rejects revocation with an invalid continue token', async () => {
      const keys = generateTestKeys();
      const created = await createInteractiveGrant(keys);
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      try {
        await authClient.revokeGrant(
          created.id,
          signatureData,
          created.continueId,
          'invalid-continue-token'
        );
        assert.fail('expected error for invalid continue token');
      } catch (e) {
        assert.ok(e instanceof AuthClientInvalidContinuationError);
        assert.equal(e.message, 'Invalid continue token or continue id');
      }
    });

    test('rejects revocation with an invalid signature', async () => {
      const clientKeys = generateTestKeys();
      const created = await createInteractiveGrant(clientKeys);

      const signerKeys = generateTestKeys();
      const signatureData = await signedSignatureData(
        signerKeys.privateKey,
        clientKeys.publicKey.kid
      );

      try {
        await authClient.revokeGrant(
          created.id,
          signatureData,
          created.continueId,
          created.continueToken
        );
        assert.fail('expected error for invalid signature');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });

    test('rejects revoking an already-revoked grant', async () => {
      const keys = generateTestKeys();
      const created = await createInteractiveGrant(keys);
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      await authClient.revokeGrant(
        created.id,
        signatureData,
        created.continueId,
        created.continueToken
      );

      try {
        await authClient.revokeGrant(
          created.id,
          await signedSignatureData(keys.privateKey, keys.publicKey.kid),
          created.continueId,
          created.continueToken
        );
        assert.fail('expected error revoking an already-revoked grant');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });
  });

  describe('adminRevokeGrant', () => {
    test('revokes an issued grant', async () => {
      const keys = generateTestKeys();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );
      const created = await authClient.createGrant(
        JSON.stringify(keys.publicKey),
        signatureData,
        {
          access: [
            makeAccessItem({ type: 'INCOMING_PAYMENT', actions: ['READ'] })
          ],
          start: ['redirect']
        }
      );

      const result = await authClient.adminRevokeGrant(created.id);

      assert.ok(result);
      assert.equal(result.id, created.id);

      const grant = await authClient.getGrant(created.id);
      assert.ok(grant);
      assert.equal(grant.state, 'REVOKED');
    });

    test('revokes a pending interactive grant without a signature or continue credentials', async () => {
      const keys = generateTestKeys();
      const created = await createInteractiveGrant(keys);
      assert.ok(created.continueId);
      assert.ok(created.continueToken);

      const result = await authClient.adminRevokeGrant(created.id);

      assert.ok(result);
      assert.equal(result.id, created.id);

      const grant = await authClient.getGrant(created.id);
      assert.ok(grant);
      assert.equal(grant.state, 'REVOKED');
    });

    test('rejects revoking an unknown grant id', async () => {
      try {
        await authClient.adminRevokeGrant(randomUUID());
        assert.fail('expected error for unknown grant');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });

    test('rejects revoking an already-revoked grant', async () => {
      const keys = generateTestKeys();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );
      const created = await authClient.createGrant(
        JSON.stringify(keys.publicKey),
        signatureData,
        {
          access: [
            makeAccessItem({ type: 'INCOMING_PAYMENT', actions: ['READ'] })
          ],
          start: ['redirect']
        }
      );

      await authClient.adminRevokeGrant(created.id);

      try {
        await authClient.adminRevokeGrant(created.id);
        assert.fail('expected error revoking an already-revoked grant');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });
  });

  describe('getGrant', () => {
    test('returns the grant for an existing id', async () => {
      const keys = generateTestKeys();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      const access = makeAccessItem({
        type: 'INCOMING_PAYMENT',
        actions: ['READ']
      });
      const createResult = await authClient.createGrant(
        JSON.stringify(keys.publicKey),
        signatureData,
        { access: [access], start: ['redirect'] }
      );

      const result = await authClient.getGrant(createResult.id);

      assert.ok(result);
      assert.equal(result.id, createResult.id);
      assert.equal(result.state, 'ISSUED');
      assert.ok(result.continueToken);
      assert.ok(result.continueId);
      assert.equal(result.client, JSON.stringify(keys.publicKey));
      assert.equal(result.accesses.length, 1);
    });

    test('resolves null for an id that does not exist', async () => {
      assert.equal(await authClient.getGrant(randomUUID()), null);
    });
  });

  describe('introspectToken', () => {
    async function createIssuedGrant(access: AccessItem[]): Promise<{
      id: string;
      tokenValue: string;
      keys: ReturnType<typeof generateTestKeys>;
    }> {
      const keys = generateTestKeys();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );
      const createResult = await authClient.createGrant(
        JSON.stringify(keys.publicKey),
        signatureData,
        { access, start: ['redirect'] }
      );

      return {
        id: createResult.id,
        tokenValue: createResult.accessTokenValue as string,
        keys
      };
    }

    const sign = (keys: ReturnType<typeof generateTestKeys>) =>
      signedSignatureData(keys.privateKey, keys.publicKey.kid);

    test('returns active: true for a valid access token', async () => {
      const access = [
        makeAccessItem({ type: 'INCOMING_PAYMENT', actions: ['READ'] })
      ];
      const { id, tokenValue, keys } = await createIssuedGrant(access);

      const result = await authClient.introspectToken(
        id,
        await sign(keys),
        tokenValue,
        access
      );

      assert.equal(result.active, true);
      assert.equal(result.grantId, id);
      assert.deepStrictEqual(result.access, access);
    });

    test('rejects with AuthClientUnauthorizedRequestError when signed by a different key', async () => {
      const access = [
        makeAccessItem({ type: 'INCOMING_PAYMENT', actions: ['READ'] })
      ];
      const { id, tokenValue } = await createIssuedGrant(access);

      await assert.rejects(
        authClient.introspectToken(
          id,
          await sign(generateTestKeys()),
          tokenValue,
          access
        ),
        AuthClientUnauthorizedRequestError
      );
    });

    test('returns active: false for a token value that does not match', async () => {
      const access = [
        makeAccessItem({ type: 'INCOMING_PAYMENT', actions: ['READ'] })
      ];
      const { id, keys } = await createIssuedGrant(access);

      const result = await authClient.introspectToken(
        id,
        await sign(keys),
        'unknown-token-value',
        []
      );

      assert.equal(result.active, false);
      assert.equal(result.access.length, 0);
    });

    test('restricts the returned access to the requested access items', async () => {
      const access = [
        makeAccessItem({ type: 'INCOMING_PAYMENT', actions: ['READ'] }),
        makeAccessItem({ type: 'QUOTE', actions: ['CREATE'] })
      ];
      const { id, tokenValue, keys } = await createIssuedGrant(access);

      const result = await authClient.introspectToken(
        id,
        await sign(keys),
        tokenValue,
        [access[0]]
      );

      assert.equal(result.active, true);
      assert.deepStrictEqual(result.access, [access[0]]);
    });

    test('returns only the covered access items when the grant does not cover every requested item', async () => {
      const access = [
        makeAccessItem({ type: 'INCOMING_PAYMENT', actions: ['READ'] })
      ];
      const { id, tokenValue, keys } = await createIssuedGrant(access);

      const result = await authClient.introspectToken(
        id,
        await sign(keys),
        tokenValue,
        [...access, makeAccessItem({ type: 'QUOTE', actions: ['CREATE'] })]
      );

      assert.equal(result.active, true);
      assert.deepStrictEqual(result.access, access);
    });

    test('returns active: false when the grant does not exist', async () => {
      const result = await authClient.introspectToken(
        randomUUID(),
        await sign(generateTestKeys()),
        'some-token-value',
        []
      );

      assert.equal(result.active, false);
    });
  });
  describe('outgoing payment grant spent amounts', () => {
    // Takes an outgoing payment grant through the interaction flow so it is
    // ISSUED, which is required before spent amounts can be validated.
    async function createIssuedOutgoingPaymentGrant(
      limits?: AccessLimits
    ): Promise<{
      id: string;
      tokenValue: string;
      keys: ReturnType<typeof generateTestKeys>;
    }> {
      const keys = generateTestKeys();
      const created = await authClient.createGrant(
        registerWalletAddress(keys.publicKey, `Test Client ${randomUUID()}`),
        await signedSignatureData(keys.privateKey, keys.publicKey.kid),
        {
          access: [
            makeAccessItem({
              type: 'OUTGOING_PAYMENT',
              actions: ['CREATE'],
              ...(limits ? { limits } : {})
            })
          ],
          start: ['redirect'],
          finish: {
            method: 'REDIRECT',
            uri: 'https://client.example/finish',
            nonce: 'finish-nonce'
          }
        }
      );

      const { nonce } = await authClient.startInteraction(created.id);
      await authClient.acceptInteraction(created.id);
      const { interactRef } = await authClient.finishInteraction(
        created.id,
        nonce
      );

      // We must wait at least 5 seconds before continuing grant
      await new Promise((resolve) => setTimeout(resolve, 5_100));

      const continued = await authClient.continueGrant(
        created.id,
        await signedSignatureData(keys.privateKey, keys.publicKey.kid),
        created.continueId,
        created.continueToken,
        interactRef
      );

      return {
        id: created.id,
        tokenValue: continued.accessTokenValue as string,
        keys
      };
    }

    const debitLimit = (value: string): AccessLimits => ({
      debitAmount: { assetCode: 'USD', assetScale: 2, value }
    });

    describe('introspectToken with returnSpentAmounts', () => {
      const createAccess = [
        makeAccessItem({ type: 'OUTGOING_PAYMENT', actions: ['CREATE'] })
      ];

      test('returns the grant spent amounts for an active token', async () => {
        const { id, tokenValue, keys } = await createIssuedOutgoingPaymentGrant(
          debitLimit('100')
        );
        await authClient.validateOutgoingPaymentGrantLimit(
          id,
          40n,
          35n,
          new Date().toISOString()
        );

        const result = await authClient.introspectToken(
          id,
          await signedSignatureData(keys.privateKey, keys.publicKey.kid),
          tokenValue,
          createAccess,
          { returnSpentAmounts: true }
        );

        assert.equal(result.active, true);
        assert.equal(result.grantId, id);
        assert.equal(result.access.length, 1);
        assert.deepStrictEqual(result.spentAmounts, {
          grantId: id,
          totalSpentDebitAmount: 40n,
          totalSpentReceiveAmount: 35n,
          intervalSpentDebitAmount: undefined,
          intervalSpentReceiveAmount: undefined
        });
      });

      test('returns the current interval spent amounts for a grant with an interval', async () => {
        const { id, tokenValue, keys } = await createIssuedOutgoingPaymentGrant(
          {
            ...debitLimit('100'),
            interval: 'R/2026-01-01T00:00:00Z/P1M'
          }
        );
        await authClient.validateOutgoingPaymentGrantLimit(
          id,
          10n,
          8n,
          new Date().toISOString()
        );

        const result = await authClient.introspectToken(
          id,
          await signedSignatureData(keys.privateKey, keys.publicKey.kid),
          tokenValue,
          createAccess,
          { returnSpentAmounts: true }
        );

        assert.equal(result.spentAmounts?.intervalSpentDebitAmount, 10n);
        assert.equal(result.spentAmounts?.intervalSpentReceiveAmount, 8n);
      });

      test('omits spent amounts when the requested access is not granted', async () => {
        const { id, tokenValue, keys } = await createIssuedOutgoingPaymentGrant(
          debitLimit('100')
        );

        const result = await authClient.introspectToken(
          id,
          await signedSignatureData(keys.privateKey, keys.publicKey.kid),
          tokenValue,
          [makeAccessItem({ type: 'INCOMING_PAYMENT', actions: ['READ'] })],
          { returnSpentAmounts: true }
        );

        assert.equal(result.active, true);
        assert.equal(result.access.length, 0);
        assert.equal(result.spentAmounts, undefined);
      });

      test('omits spent amounts for an inactive token', async () => {
        const { id, keys } = await createIssuedOutgoingPaymentGrant(
          debitLimit('100')
        );

        const result = await authClient.introspectToken(
          id,
          await signedSignatureData(keys.privateKey, keys.publicKey.kid),
          'unknown-token-value',
          createAccess,
          { returnSpentAmounts: true }
        );

        assert.equal(result.active, false);
        assert.equal(result.spentAmounts, undefined);
      });
    });

    test('adds the amounts to the grant spent totals', async () => {
      const { id } = await createIssuedOutgoingPaymentGrant(debitLimit('100'));
      const createdAt = new Date().toISOString();

      const first = await authClient.validateOutgoingPaymentGrantLimit(
        id,
        40n,
        35n,
        createdAt
      );
      assert.deepStrictEqual(first, {
        grantId: id,
        totalSpentDebitAmount: 40n,
        totalSpentReceiveAmount: 35n,
        intervalSpentDebitAmount: undefined,
        intervalSpentReceiveAmount: undefined
      });

      const second = await authClient.validateOutgoingPaymentGrantLimit(
        id,
        60n,
        50n,
        createdAt
      );
      assert.equal(second.totalSpentDebitAmount, 100n);
      assert.equal(second.totalSpentReceiveAmount, 85n);
    });

    test('returns interval spent amounts for a grant with an interval', async () => {
      const { id } = await createIssuedOutgoingPaymentGrant({
        ...debitLimit('100'),
        interval: 'R/2026-01-01T00:00:00Z/P1M'
      });

      const result = await authClient.validateOutgoingPaymentGrantLimit(
        id,
        10n,
        8n,
        new Date().toISOString()
      );

      assert.equal(result.intervalSpentDebitAmount, 10n);
      assert.equal(result.intervalSpentReceiveAmount, 8n);
    });

    test('rejects with AuthClientInsufficientGrantError when the debit limit would be exceeded', async () => {
      const { id } = await createIssuedOutgoingPaymentGrant(debitLimit('100'));

      await assert.rejects(
        authClient.validateOutgoingPaymentGrantLimit(
          id,
          101n,
          90n,
          new Date().toISOString()
        ),
        AuthClientInsufficientGrantError
      );
    });

    test('does not overspend the debit limit under concurrent requests', async () => {
      const { id } = await createIssuedOutgoingPaymentGrant(debitLimit('100'));
      const createdAt = new Date().toISOString();

      const results = await Promise.allSettled([
        authClient.validateOutgoingPaymentGrantLimit(id, 40n, 40n, createdAt),
        authClient.validateOutgoingPaymentGrantLimit(id, 40n, 40n, createdAt),
        authClient.validateOutgoingPaymentGrantLimit(id, 40n, 40n, createdAt)
      ]);

      const fulfilled = results.filter(
        (r): r is PromiseFulfilledResult<GrantSpentAmountsResult> =>
          r.status === 'fulfilled'
      );
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected'
      );

      assert.equal(fulfilled.length, 2);
      assert.equal(rejected.length, 1);
      assert.ok(rejected[0].reason instanceof AuthClientInsufficientGrantError);
      assert.deepStrictEqual(
        fulfilled.map((r) => r.value.totalSpentDebitAmount).sort(),
        [40n, 80n]
      );

      // The remaining 20 can still be spent, landing exactly on the limit
      const remaining = await authClient.validateOutgoingPaymentGrantLimit(
        id,
        20n,
        20n,
        createdAt
      );
      assert.equal(remaining.totalSpentDebitAmount, 100n);

      await assert.rejects(
        authClient.validateOutgoingPaymentGrantLimit(id, 1n, 1n, createdAt),
        AuthClientInsufficientGrantError
      );
    });

    test('rejects with AuthClientInvalidGrantError for a grant that is not issued', async () => {
      const keys = generateTestKeys();
      const { id } = await createInteractiveGrant(keys);

      await assert.rejects(
        authClient.validateOutgoingPaymentGrantLimit(
          id,
          10n,
          10n,
          new Date().toISOString()
        ),
        AuthClientInvalidGrantError
      );
    });

    test('rejects with AuthClientGrantNotFoundError for an unknown grant', async () => {
      await assert.rejects(
        authClient.validateOutgoingPaymentGrantLimit(
          randomUUID(),
          10n,
          10n,
          new Date().toISOString()
        ),
        AuthClientGrantNotFoundError
      );
    });
  });

  describe('startInteraction', () => {
    test('starts the interaction for a pending interactive grant', async () => {
      const { id } = await createInteractiveGrant();
      const result = await authClient.startInteraction(id);

      assert.ok(result);
      assert.equal(result.id, id);
    });

    test('unknown grant id is rejected', async () => {
      try {
        await authClient.startInteraction(randomUUID());
        assert.fail('expected error for unknown grant');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });
  });

  async function createGrantWithStartedInteraction(): Promise<{
    id: string;
  }> {
    const keys = generateTestKeys();
    const signatureData = await signedSignatureData(
      keys.privateKey,
      keys.publicKey.kid
    );

    const grant = await authClient.createGrant(
      registerWalletAddress(keys.publicKey, `Test Client ${randomUUID()}`),
      signatureData,
      {
        access: [
          makeAccessItem({ type: 'OUTGOING_PAYMENT', actions: ['CREATE'] })
        ],
        start: ['redirect']
      }
    );

    const id = grant.id;
    await authClient.startInteraction(id);

    return { id };
  }

  describe('acceptInteraction', () => {
    test('accepts a pending interaction', async () => {
      const { id } = await createGrantWithStartedInteraction();

      const result = await authClient.acceptInteraction(id);

      assert.ok(result);
      assert.equal(result.success, true);
    });

    test('a mismatched nonce is rejected', async () => {
      const { id } = await createGrantWithStartedInteraction();

      try {
        await authClient.acceptInteraction(id);
        assert.fail('expected error for mismatched nonce');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });

    test('unknown grant id is rejected', async () => {
      try {
        await authClient.acceptInteraction(randomUUID());
        assert.fail('expected error for unknown grant');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });
  });

  describe('rejectInteraction', () => {
    test('rejects a pending interaction', async () => {
      const { id } = await createGrantWithStartedInteraction();

      const result = await authClient.rejectInteraction(id);

      assert.ok(result);
      assert.equal(result.success, true);
    });

    test('a mismatched nonce is rejected', async () => {
      const { id } = await createGrantWithStartedInteraction();

      try {
        await authClient.rejectInteraction(id);
        assert.fail('expected error for mismatched nonce');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });

    test('unknown grant id is rejected', async () => {
      try {
        await authClient.rejectInteraction(randomUUID());
        assert.fail('expected error for unknown grant');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });
  });

  describe('finishInteraction', () => {
    const FINISH_NONCE = 'client-finish-nonce';

    async function createInteractiveGrant(): Promise<{ id: string }> {
      const keys = generateTestKeys();
      const signatureData = await signedSignatureData(
        keys.privateKey,
        keys.publicKey.kid
      );

      const grant = await authClient.createGrant(
        registerWalletAddress(keys.publicKey, `Test Client ${randomUUID()}`),
        signatureData,
        {
          access: [
            makeAccessItem({ type: 'OUTGOING_PAYMENT', actions: ['CREATE'] })
          ],
          start: ['redirect'],
          finish: {
            method: 'redirect',
            uri: 'https://client.example/finish',
            nonce: FINISH_NONCE
          }
        }
      );

      return { id: grant.id };
    }

    async function startAndHandleInteraction(
      id: string,
      choice: 'accept' | 'reject'
    ): Promise<{ nonce: string }> {
      const { nonce } = await authClient.startInteraction(id);

      if (choice === 'accept') {
        await authClient.acceptInteraction(id);
      } else {
        await authClient.rejectInteraction(id);
      }

      return { nonce };
    }

    test('finishes an accepted interaction and returns the interact and finish nonces', async () => {
      const { id } = await createInteractiveGrant();
      const { nonce } = await startAndHandleInteraction(id, 'accept');

      const result = await authClient.finishInteraction(id, nonce);

      assert.ok(result);
      assert.equal(result.id, id);
      assert.equal(result.interactNonce, nonce);
      assert.equal(result.clientNonce, FINISH_NONCE);
      assert.ok(result.interactRef);

      const grant = await authClient.getGrant(id);
      assert.ok(grant);
      assert.equal(grant.state, 'APPROVED');
    });

    test('finishes a rejected interaction', async () => {
      const { id } = await createInteractiveGrant();
      const { nonce } = await startAndHandleInteraction(id, 'reject');

      const result = await authClient.finishInteraction(id, nonce);

      assert.ok(result);
      assert.equal(result.id, id);

      const grant = await authClient.getGrant(id);
      assert.ok(grant);
      assert.equal(grant.state, 'REJECTED');
    });

    test('unknown grant id is rejected', async () => {
      try {
        await authClient.finishInteraction(randomUUID(), 'some-nonce');
        assert.fail('expected error for unknown grant');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });

    test('rejects finishing an interaction that has not yet been accepted or rejected', async () => {
      const { id } = await createInteractiveGrant();
      const { nonce } = await authClient.startInteraction(id);

      try {
        await authClient.finishInteraction(id, nonce);
        assert.fail('expected error for a still-pending interaction');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });

    test('rejects an incorrect nonce', async () => {
      const { id } = await createInteractiveGrant();
      await startAndHandleInteraction(id, 'accept');

      try {
        await authClient.finishInteraction(id, 'incorrect-nonce');
        assert.fail('expected error for incorrect nonce');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });

    test('rejects finishing an interaction that has already been finished', async () => {
      const { id } = await createInteractiveGrant();
      const { nonce } = await startAndHandleInteraction(id, 'accept');

      await authClient.finishInteraction(id, nonce);

      try {
        await authClient.finishInteraction(id, nonce);
        assert.fail('expected error for an already-finished interaction');
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    });
  });
});
