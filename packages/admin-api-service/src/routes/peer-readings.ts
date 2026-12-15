'use strict';

import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { IlpClient, IlpClientPeerNotFoundError } from 'ilp-client-lib';
import { PalClient } from 'pal-client-lib';
import type {
  components,
  operations
} from '../types/generated/admin-api-types.js';

type PeerAccountBalance = components['schemas']['PeerAccountBalance'];

interface PeerReadingRouteOptions extends FastifyPluginOptions {
  palClient: PalClient;
  ilpClient: IlpClient;
}

// Rhyza's own figures for a peer, so the peer's operator can reconcile with
// them. These routes only read.
export async function peerReadingRoutes(
  server: FastifyInstance,
  opts: PeerReadingRouteOptions
): Promise<void> {
  const { palClient, ilpClient } = opts;

  server.get<{
    Params: { id: string };
  }>('/peers/:id/balances', async (request, reply) => {
    const { id } = request.params;

    const peer = await palClient.getPeer(id);
    if (!peer) {
      return reply.status(404).send({ error: `Peer ${id} not found` });
    }

    const accounts: PeerAccountBalance[] = [];
    if (peer.ledgerAccounts) {
      const accountIds = [
        peer.ledgerAccounts.peerLiquidityAccId,
        peer.ledgerAccounts.peerClearingAccId,
        peer.ledgerAccounts.aseLiquidityAccId,
        peer.ledgerAccounts.aseClearingAccId,
        peer.ledgerAccounts.suspenseAccId
      ];
      const totals = await palClient.getLedgerAccountTotals(accountIds);
      for (const accountId of accountIds) {
        const account = totals.find((t) => t.accountId === accountId);
        if (!account) continue;
        accounts.push({
          type: account.type as PeerAccountBalance['type'],
          amountScale: account.amountScale,
          balance: account.balance,
          packetsIn: account.packetsIn,
          packetsOut: account.packetsOut
        });
      }
    }

    const balances: components['schemas']['PeerBalances'] = {
      peerId: id,
      assetCode: peer.assetCode,
      accounts
    };
    return reply.status(200).send(balances);
  });

  server.get<{
    Params: { id: string };
    Querystring: operations['listLateFulfills']['parameters']['query'];
  }>(
    '/peers/:id/late-fulfills',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['since'],
          properties: { since: { type: 'string', format: 'date-time' } }
        }
      }
    },
    async (request, reply) => {
      const { id } = request.params;
      const since = new Date(request.query.since);
      // The format allows a leap second, which a Date can't hold
      if (Number.isNaN(since.getTime())) {
        return reply.status(400).send({ error: 'since is not a valid time' });
      }

      try {
        const lateFulfills = await ilpClient.listLateFulfills(id, since);
        const response: components['schemas']['LateFulfillsResponse'] = {
          lateFulfills: lateFulfills.map((packet) => ({
            requestId: packet.requestId,
            amount: packet.amount,
            fulfilledAt: packet.fulfilledAt.toISOString()
          }))
        };
        return reply.status(200).send(response);
      } catch (err) {
        if (err instanceof IlpClientPeerNotFoundError) {
          return reply.status(404).send({ error: `Peer ${id} not found` });
        }
        throw err;
      }
    }
  );
}
