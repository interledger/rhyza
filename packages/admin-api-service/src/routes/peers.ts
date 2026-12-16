'use strict';

import {
  FastifyInstance,
  FastifyPluginOptions,
  FastifyReply,
  FastifyRequest
} from 'fastify';
import {
  PalClient,
  PalClientInvalidArgumentError,
  PalClientPeerAlreadyActiveError,
  PalClientPeerAlreadyExistsError,
  PalClientPeerAlreadyInactiveError,
  PalClientPeerNotFoundError
} from 'pal-client-lib';
import { IIlpClientHttp, IIlpClientPeer, IlpClient } from 'ilp-client-lib';
import type { components } from '../types/generated/admin-api-types.js';

type PeerCreate = components['schemas']['PeerCreate'];
type PeerHttp = components['schemas']['PeerHttp'];
type Peer = components['schemas']['Peer'];
type ErrorResponse = components['schemas']['ErrorResponse'];
type IPalPeerDto = NonNullable<Awaited<ReturnType<PalClient['getPeer']>>>;

interface PeerRouteOptions extends FastifyPluginOptions {
  palClient: PalClient;
  ilpClient: IlpClient;
}

// PAL keeps route prefixes without a trailing dot, each once
function normalizedPrefixes(prefixes: string[]): string[] {
  const trimmed = prefixes.map((prefix) =>
    prefix.endsWith('.') ? prefix.slice(0, -1) : prefix
  );
  return [...new Set(trimmed)].sort();
}

function samePalSettings(stored: IPalPeerDto, body: PeerCreate): boolean {
  const comms = stored.communicationMethodDefinition;
  const storedPrefixes = normalizedPrefixes(comms?.routePrefixes ?? []);
  const askedPrefixes = normalizedPrefixes(body.ilpRoutePrefixes ?? []);
  return (
    stored.name === body.name &&
    stored.assetCode === body.assetCode &&
    stored.assetScale === body.assetScale &&
    comms?.staticAddress === body.ilpStaticAddress &&
    storedPrefixes.length === askedPrefixes.length &&
    storedPrefixes.every((prefix, i) => prefix === askedPrefixes[i])
  );
}

function sameHttp(stored: IIlpClientHttp, asked: PeerHttp): boolean {
  return (
    stored.outgoing.endpoint === asked.outgoing.endpoint &&
    stored.outgoing.callbackEndpoint === asked.outgoing.callbackEndpoint &&
    stored.outgoing.authToken === asked.outgoing.authToken &&
    (stored.incoming?.authToken ?? undefined) ===
      (asked.incoming?.authToken ?? undefined)
  );
}

// The ILP connector service's own rules for these settings, checked before
// anything is stored: refused there, they would look like a failure that
// repeating the request can fix.
function invalidHttp(http: PeerHttp): string | undefined {
  const { endpoint, callbackEndpoint, authToken } = http.outgoing;
  for (const [field, value] of Object.entries({ endpoint, callbackEndpoint })) {
    const protocol = URL.canParse(value) ? new URL(value).protocol : undefined;
    if (protocol !== 'http:' && protocol !== 'https:') {
      return `http.outgoing.${field} must be an http or https URL`;
    }
  }
  if (authToken.trim() === '') {
    return 'http.outgoing.authToken must not be empty';
  }
  if (http.incoming?.authToken?.trim() === '') {
    return 'http.incoming.authToken must not be empty';
  }
  return undefined;
}

// Active only when both PAL and the ILP connector service have it active
function isActive(pal: IPalPeerDto, ilp: IIlpClientPeer | null): boolean {
  return pal.active && ilp !== null && ilp.isActive !== false;
}

function peerFrom(pal: IPalPeerDto, ilp: IIlpClientPeer | null): Peer {
  const comms = pal.communicationMethodDefinition;
  return {
    id: pal.id,
    name: pal.name,
    assetCode: pal.assetCode,
    assetScale: pal.assetScale,
    ilpStaticAddress: comms?.staticAddress ?? '',
    ilpRoutePrefixes: comms?.routePrefixes ?? [],
    isActive: isActive(pal, ilp),
    connector: ilp
      ? {
          configured: true,
          isActive: ilp.isActive !== false,
          endpoint: ilp.http.outgoing.endpoint,
          callbackEndpoint: ilp.http.outgoing.callbackEndpoint,
          hasIncomingToken: Boolean(ilp.http.incoming?.authToken)
        }
      : { configured: false }
  };
}

interface Failure {
  status: number;
  body: ErrorResponse;
}

const peerExists = (error: string): ErrorResponse => ({
  error,
  code: 'PEER_EXISTS'
});

const otherConnectorSettings = (id: string): ErrorResponse =>
  peerExists(
    `Peer ${id} already exists with other connector settings; change them with PUT /peers/${id}/http`
  );

// PAL stores a peer before its ledger accounts. Given connector settings or
// activated without them, it would look finished and couldn't move money.
const noLedgerAccounts = (id: string): ErrorResponse => ({
  error: `Peer ${id} has no ledger accounts in PAL yet; repeat the request once PAL has created them.`
});

const connectorUnreadable = (id: string, err: unknown): ErrorResponse => ({
  error: `The ILP connector settings of peer ${id} could not be read: ${(err as Error).message}. Repeat the request.`
});

export async function peerRoutes(
  server: FastifyInstance,
  opts: PeerRouteOptions
): Promise<void> {
  const { palClient, ilpClient } = opts;

  // The ILP connector settings of a peer PAL has. If they can't be stored,
  // the PAL peer is deactivated, so that it isn't used half-made, and the
  // answer to send is returned: the client repeats the request to finish
  // the peer. (Not the reply itself: it is a thenable, so awaiting it would
  // lose it.)
  async function configureConnector(
    request: FastifyRequest,
    body: PeerCreate
  ): Promise<Failure | undefined> {
    const { id, http } = body;
    try {
      await ilpClient.createPeer(id, http, body.isActive);
      return undefined;
    } catch (err) {
      // The settings can be there all the same: another request stored them,
      // or this one did after its answer timed out. That peer is complete,
      // so it isn't deactivated.
      let connector: IIlpClientPeer | null = null;
      try {
        connector = await ilpClient.getPeer(id);
      } catch (error) {
        request.log.error(
          error,
          `Failed to read ILP peer ${id} after ILP createPeer failure`
        );
      }
      if (connector) {
        return sameHttp(connector.http, http)
          ? undefined
          : { status: 409, body: otherConnectorSettings(id) };
      }

      let deactivation = 'The PAL peer has been deactivated';
      try {
        await palClient.deactivatePeer(id);
      } catch (error) {
        if (!(error instanceof PalClientPeerAlreadyInactiveError)) {
          deactivation = 'The PAL peer could not be deactivated';
          request.log.error(
            error,
            `Failed to deactivate PAL peer ${id} after ILP createPeer failure`
          );
        }
      }
      return {
        status: 502,
        body: {
          error: `Peer ${id} was created in PAL but ILP connector configuration failed: ${(err as Error).message}. ${deactivation}; repeat the request to finish it.`
        }
      };
    }
  }

  // A repeated POST /peers. The same settings are confirmed, and a peer
  // whose connector settings are missing, after a 502, is finished and
  // activated again. Other settings for the same id are refused.
  async function finishExistingPeer(
    request: FastifyRequest,
    reply: FastifyReply,
    stored: IPalPeerDto,
    body: PeerCreate
  ): Promise<FastifyReply> {
    const { id } = body;
    if (!samePalSettings(stored, body)) {
      return reply
        .status(409)
        .send(peerExists(`Peer ${id} already exists with other settings`));
    }
    if (!stored.ledgerAccounts) {
      return reply.status(502).send(noLedgerAccounts(id));
    }

    let connector: IIlpClientPeer | null;
    try {
      connector = await ilpClient.getPeer(id);
    } catch (err) {
      return reply.status(502).send(connectorUnreadable(id, err));
    }
    if (connector) {
      if (!sameHttp(connector.http, body.http)) {
        return reply.status(409).send(otherConnectorSettings(id));
      }
      // An inactive peer stays inactive, since it may have been deactivated
      // on purpose: PAL's deactivation is mirrored to the connector, so one
      // left by a 502 looks the same. The answer says so.
      return reply
        .status(200)
        .send({ id, isActive: isActive(stored, connector) });
    }

    const failed = await configureConnector(request, body);
    if (failed) {
      return reply.status(failed.status).send(failed.body);
    }
    // Activating in PAL also activates the connector, so a peer asked for
    // as inactive is left inactive in both. Asked even if PAL had the peer
    // active above: an overlapping request that failed can have deactivated
    // it since.
    if (body.isActive !== false) {
      try {
        await palClient.activatePeer(id);
      } catch (err) {
        if (!(err instanceof PalClientPeerAlreadyActiveError)) {
          return reply.status(502).send({
            error: `Peer ${id} is configured but could not be activated: ${(err as Error).message}. Activate it with POST /peers/${id}/activate.`
          });
        }
      }
    }
    return reply.status(201).send({ id });
  }

  server.post<{
    Body: PeerCreate;
  }>(
    '/peers',
    {
      schema: { body: { $ref: '#/components/schemas/PeerCreate#' } }
    },
    async (request, reply) => {
      const {
        id,
        name,
        assetCode,
        assetScale,
        ilpStaticAddress,
        ilpRoutePrefixes
      } = request.body;

      const invalid = invalidHttp(request.body.http);
      if (invalid) {
        return reply.status(400).send({ error: invalid });
      }

      const stored = await palClient.getPeer(id);
      if (stored) {
        return finishExistingPeer(request, reply, stored, request.body);
      }

      try {
        await palClient.createPeer(
          id,
          name,
          assetCode,
          assetScale,
          ilpStaticAddress,
          ilpRoutePrefixes ?? []
        );
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        if (err instanceof PalClientInvalidArgumentError) {
          return reply.status(400).send({ error: err.message });
        }
        // PAL answers ALREADY_EXISTS for a prefix another peer routes by
        if (err instanceof PalClientPeerAlreadyExistsError) {
          return reply
            .status(409)
            .send({ error: err.message, code: 'ROUTE_PREFIX_TAKEN' });
        }
        // The same id, created by another request since the read above
        if (
          err.message?.includes('already exists') ||
          err.details?.includes('already exists')
        ) {
          return reply.status(409).send(peerExists(err.message));
        }
        throw err;
      }

      const failed = await configureConnector(request, request.body);
      if (failed) {
        return reply.status(failed.status).send(failed.body);
      }
      return reply.status(201).send({ id });
    }
  );

  server.get<{
    Params: { id: string };
  }>('/peers/:id', async (request, reply) => {
    const { id } = request.params;
    const stored = await palClient.getPeer(id);
    if (!stored) {
      return reply.status(404).send({ error: `Peer ${id} not found` });
    }
    let connector: IIlpClientPeer | null;
    try {
      connector = await ilpClient.getPeer(id);
    } catch (err) {
      return reply.status(502).send(connectorUnreadable(id, err));
    }
    return reply.status(200).send(peerFrom(stored, connector));
  });

  server.put<{
    Params: { id: string };
    Body: PeerHttp;
  }>(
    '/peers/:id/http',
    {
      schema: { body: { $ref: '#/components/schemas/PeerHttp#' } }
    },
    async (request, reply) => {
      const { id } = request.params;
      const invalid = invalidHttp(request.body);
      if (invalid) {
        return reply.status(400).send({ error: invalid });
      }
      const stored = await palClient.getPeer(id);
      if (!stored) {
        return reply.status(404).send({ error: `Peer ${id} not found` });
      }
      try {
        if (await ilpClient.getPeer(id)) {
          // Without isActive: the ILP connector service keeps its own
          await ilpClient.updatePeer(id, request.body);
        } else if (!stored.ledgerAccounts) {
          // PAL activates the peer when it gets its accounts, and doesn't
          // tell the connector, where the peer would stay inactive
          return reply.status(502).send(noLedgerAccounts(id));
        } else {
          await ilpClient.createPeer(id, request.body, stored.active);
        }
      } catch (err) {
        return reply.status(502).send({
          error: `The ILP connector settings of peer ${id} could not be stored: ${(err as Error).message}. Repeat the request.`
        });
      }
      return reply.status(204).send();
    }
  );

  server.post<{
    Params: { id: string };
  }>('/peers/:id/activate', async (request, reply) => {
    try {
      await palClient.activatePeer(request.params.id);
      return reply.status(204).send();
    } catch (err) {
      if (err instanceof PalClientPeerNotFoundError) {
        return reply.status(404).send({ error: err.message });
      }
      if (err instanceof PalClientPeerAlreadyActiveError) {
        return reply.status(409).send({ error: err.message });
      }
      throw err;
    }
  });

  server.post<{
    Params: { id: string };
  }>('/peers/:id/deactivate', async (request, reply) => {
    try {
      await palClient.deactivatePeer(request.params.id);
      return reply.status(204).send();
    } catch (err) {
      if (err instanceof PalClientPeerNotFoundError) {
        return reply.status(404).send({ error: err.message });
      }
      if (err instanceof PalClientPeerAlreadyInactiveError) {
        return reply.status(409).send({ error: err.message });
      }
      throw err;
    }
  });
}
