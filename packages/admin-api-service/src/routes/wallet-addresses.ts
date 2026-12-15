'use strict';

import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import {
  PalClient,
  PalClientDuplicateWalletAddressKeyError,
  PalClientDuplicateWalletAddressPasskeyError,
  PalClientInvalidWalletAddressJwkError,
  PalClientInvalidWalletAddressPasskeyError,
  PalClientWalletAddressKeyAlreadyRevokedError,
  PalClientWalletAddressKeyNotFoundError,
  PalClientWalletAddressAlreadyActiveError,
  PalClientWalletAddressAlreadyInactiveError,
  PalClientWalletAddressNotFoundError,
  PalClientWalletAddressPasskeyAlreadyRevokedError,
  PalClientWalletAddressPasskeyNotFoundError,
  PASSKEY_CREDENTIAL_ID_MAX_LENGTH,
  assertValidWalletAddressPathName
} from 'pal-client-lib';
import type { components } from '../types/generated/admin-api-types.js';

// Fastify rejects path params longer than 100 characters by default. Passkey
// credential IDs reach the revoke route as a path param, so the server must be
// created with this limit.
export const ADMIN_API_MAX_PARAM_LENGTH = PASSKEY_CREDENTIAL_ID_MAX_LENGTH;

interface WalletAddressRouteOptions extends FastifyPluginOptions {
  palClient: PalClient;
  openPaymentsUrl: string | undefined;
}

export async function walletAddressRoutes(
  server: FastifyInstance,
  opts: WalletAddressRouteOptions
): Promise<void> {
  const { palClient, openPaymentsUrl } = opts;

  server.post<{
    Body: components['schemas']['WalletAddressCreate'];
  }>(
    '/wallet-addresses',
    {
      schema: {
        body: { $ref: '#/components/schemas/WalletAddressCreate#' }
      }
    },
    async (request, reply) => {
      const { pathName, publicName, assetCode, isActive } = request.body;

      try {
        assertValidWalletAddressPathName(pathName);
      } catch (err) {
        return reply.status(400).send({
          error: err instanceof Error ? err.message : String(err)
        });
      }

      let result;
      try {
        result = await palClient.createWalletAddress(
          null,
          pathName,
          publicName,
          assetCode,
          isActive
        );
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        // TODO: PAL service returns gRPC code 2 (UNKNOWN) for duplicates — should probably
        // be code 6 (ALREADY_EXISTS) so we can check err.code instead of string matching.
        if (
          err.message?.includes('already exists') ||
          err.details?.includes('already exists')
        ) {
          return reply.status(409).send({ error: err.message });
        }
        throw err;
      }

      const baseUrl = openPaymentsUrl?.replace(/\/$/, '');
      const address = baseUrl
        ? `${baseUrl}/${result.pathName}`
        : result.pathName;

      return reply.status(201).send({
        id: result.id,
        address
      });
    }
  );

  server.post<{
    Params: { id: string };
  }>('/wallet-addresses/:id/activate', async (request, reply) => {
    try {
      await palClient.activateWalletAddress(request.params.id);
      return reply.status(204).send();
    } catch (err) {
      if (err instanceof PalClientWalletAddressNotFoundError) {
        return reply.status(404).send({ error: err.message });
      }
      if (err instanceof PalClientWalletAddressAlreadyActiveError) {
        return reply.status(409).send({ error: err.message });
      }
      throw err;
    }
  });

  server.post<{
    Params: { id: string };
  }>('/wallet-addresses/:id/deactivate', async (request, reply) => {
    try {
      await palClient.deactivateWalletAddress(request.params.id);
      return reply.status(204).send();
    } catch (err) {
      if (err instanceof PalClientWalletAddressNotFoundError) {
        return reply.status(404).send({ error: err.message });
      }
      if (err instanceof PalClientWalletAddressAlreadyInactiveError) {
        return reply.status(409).send({ error: err.message });
      }
      throw err;
    }
  });

  server.post<{
    Params: { id: string };
    Body: components['schemas']['JsonWebKey'];
  }>(
    '/wallet-addresses/:id/keys',
    {
      schema: {
        body: { $ref: '#/components/schemas/JsonWebKey#' }
      }
    },
    async (request, reply) => {
      try {
        const id = await palClient.addWalletAddressKey(
          request.params.id,
          request.body
        );
        return reply.status(201).send({ id });
      } catch (err) {
        if (err instanceof PalClientWalletAddressNotFoundError) {
          return reply.status(404).send({ error: err.message });
        }
        if (err instanceof PalClientInvalidWalletAddressJwkError) {
          return reply.status(400).send({ error: err.message });
        }
        if (err instanceof PalClientDuplicateWalletAddressKeyError) {
          return reply.status(409).send({ error: err.message });
        }
        throw err;
      }
    }
  );

  server.post<{
    Params: { id: string; keyId: string };
  }>('/wallet-addresses/:id/keys/:keyId/revoke', async (request, reply) => {
    try {
      await palClient.revokeWalletAddressKey(
        request.params.id,
        request.params.keyId
      );
      return reply.status(204).send();
    } catch (err) {
      if (err instanceof PalClientWalletAddressKeyNotFoundError) {
        return reply.status(404).send({ error: err.message });
      }
      if (err instanceof PalClientWalletAddressKeyAlreadyRevokedError) {
        return reply.status(409).send({ error: err.message });
      }
      throw err;
    }
  });

  server.post<{
    Params: { id: string };
    Body: components['schemas']['WalletAddressPasskeyCreate'];
  }>(
    '/wallet-addresses/:id/passkeys',
    {
      schema: {
        body: { $ref: '#/components/schemas/WalletAddressPasskeyCreate#' }
      }
    },
    async (request, reply) => {
      try {
        await palClient.addWalletAddressPasskey(
          request.params.id,
          request.body
        );
        return reply.status(201).send();
      } catch (err) {
        if (err instanceof PalClientWalletAddressNotFoundError) {
          return reply.status(404).send({ error: err.message });
        }
        if (err instanceof PalClientInvalidWalletAddressPasskeyError) {
          return reply.status(400).send({ error: err.message });
        }
        if (err instanceof PalClientDuplicateWalletAddressPasskeyError) {
          return reply.status(409).send({ error: err.message });
        }
        throw err;
      }
    }
  );

  server.get<{
    Params: { id: string };
    Reply:
      | components['schemas']['WalletAddressPasskeysResponse']
      | components['schemas']['ErrorResponse'];
  }>('/wallet-addresses/:id/passkeys', async (request, reply) => {
    try {
      const passkeys = await palClient.getWalletAddressPasskeys(
        request.params.id
      );
      return reply.status(200).send({
        passkeys: passkeys.map((passkey) => ({
          credentialId: passkey.credentialId,
          publicKey: passkey.publicKey,
          rpId: passkey.rpId,
          ...(passkey.transports ? { transports: passkey.transports } : {}),
          revoked: passkey.revoked,
          ...(passkey.revokedAt
            ? { revokedAt: passkey.revokedAt.toISOString() }
            : {})
        }))
      });
    } catch (err) {
      if (err instanceof PalClientWalletAddressNotFoundError) {
        return reply.status(404).send({ error: err.message });
      }
      throw err;
    }
  });

  server.post<{
    Params: { id: string; credentialId: string };
  }>(
    '/wallet-addresses/:id/passkeys/:credentialId/revoke',
    {
      schema: {
        params: {
          type: 'object',
          properties: {
            credentialId: {
              type: 'string',
              pattern: '^[A-Za-z0-9_-]+$',
              maxLength: PASSKEY_CREDENTIAL_ID_MAX_LENGTH
            }
          }
        }
      }
    },
    async (request, reply) => {
      try {
        await palClient.revokeWalletAddressPasskey(
          request.params.id,
          request.params.credentialId
        );
        return reply.status(204).send();
      } catch (err) {
        if (err instanceof PalClientWalletAddressPasskeyNotFoundError) {
          return reply.status(404).send({ error: err.message });
        }
        if (err instanceof PalClientWalletAddressPasskeyAlreadyRevokedError) {
          return reply.status(409).send({ error: err.message });
        }
        throw err;
      }
    }
  );
}
