'use strict';

import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { PalClient, pathNameFromWalletAddress } from 'pal-client-lib';
import {
  httpStatusFromGrpcError,
  PaymentsClient,
  GetPaymentIntentResult,
  CompletePaymentIntentResult,
  CreatePaymentIntentResult
} from 'payments-client-lib';
import { OpenPaymentsResourceServerRouteError } from '../errors.js';
import {
  AccessType,
  assertGrantIdentifierMatches,
  introspectToken,
  RequestAction
} from '../auth.js';
import { AuthClient } from 'auth-client-lib';
import { IJsonWebKey } from 'common-types-lib';
import { components } from '../types/generated/resource-server-types.js';
import { createStreamServer, generateStreamCredentials } from 'ilp-client-lib';
import { randomUUID } from 'crypto';
import { AddressExchange } from '../address-exchange.js';

type StreamServer = ReturnType<typeof createStreamServer>;

interface IncomingPaymentRouteOptions extends FastifyPluginOptions {
  palClient: PalClient;
  paymentsClient: PaymentsClient;
  authClient: AuthClient;
  streamServer: StreamServer;
  openPaymentsUrl: string;
  openPaymentsAuthServiceUrl: string;
  /** The address-exchange hook, when `ADDRESS_EXCHANGE_URL` is set. */
  addressExchange?: AddressExchange | null;
}

function toIncomingPaymentDetails(
  paymentIntent: GetPaymentIntentResult | CompletePaymentIntentResult,
  openPaymentsUrl: string,
  metadata?: Record<string, unknown>
): components['schemas']['incoming-payment-base-with-details'] {
  const pathName = pathNameFromWalletAddress(
    paymentIntent.receiverWalletAddress
  );
  const details: components['schemas']['incoming-payment-base-with-details'] = {
    ...toIncomingPaymentBase(paymentIntent, openPaymentsUrl),
    walletAddress: `${openPaymentsUrl}/${pathName}`
  };

  if (metadata) {
    details.metadata = metadata;
  }

  return details;
}

export function toIncomingPaymentBase(
  paymentIntent: GetPaymentIntentResult | CompletePaymentIntentResult,
  openPaymentsUrl: string
): components['schemas']['incoming-payment-base'] {
  const body: components['schemas']['incoming-payment-base'] = {
    id: `${openPaymentsUrl}/incoming-payments/${paymentIntent.id}`,
    completed: paymentIntent.state === 'COMPLETED',
    createdAt: paymentIntent.createdAt,
    receivedAmount: {
      value: String(paymentIntent.receivedAmount),
      assetCode: paymentIntent.assetCode,
      assetScale: paymentIntent.assetScale
    }
  };

  if (paymentIntent.incomingAmount != null) {
    body.incomingAmount = {
      value: String(paymentIntent.incomingAmount),
      assetCode: paymentIntent.assetCode,
      assetScale: paymentIntent.assetScale
    };
  }

  if (paymentIntent.expiresAt) {
    body.expiresAt = paymentIntent.expiresAt;
  }

  return body;
}

export async function incomingPaymentRoutes(
  server: FastifyInstance,
  opts: IncomingPaymentRouteOptions
): Promise<void> {
  const {
    palClient,
    paymentsClient,
    authClient,
    streamServer,
    openPaymentsUrl,
    openPaymentsAuthServiceUrl,
    addressExchange
  } = opts;

  /**
   * The ILP address to hand the grant's client for an incoming payment:
   * what the address-exchange hook gives, or the minted one when the hook
   * is off or there is no client (a read without a token).
   */
  const ilpAddressFor = async (
    client: string | IJsonWebKey | null,
    minted: string,
    asset: { assetCode: string; assetScale: number }
  ): Promise<string> => {
    if (!addressExchange || client === null) {
      return minted;
    }
    return addressExchange({
      client,
      ilpAddress: minted,
      assetCode: asset.assetCode,
      assetScale: asset.assetScale
    });
  };

  const introspectionOpts = {
    authClient,
    authServerUrl: openPaymentsAuthServiceUrl,
    type: AccessType.IncomingPayment
  };

  server.post<{
    Body: components['schemas']['create-incoming-payment-request'];
    Reply:
      | components['schemas']['incoming-payment-with-access-token']
      | components['schemas']['error-response'];
  }>(
    '/incoming-payments',
    {
      schema: {
        body: { $ref: '#/components/schemas/create-incoming-payment-request#' }
      },
      preHandler: async (request, reply) =>
        await introspectToken(request, reply, {
          ...introspectionOpts,
          action: RequestAction.Create,
          identifier: request.body.walletAddress
        })
    },
    async (request, reply) => {
      const {
        walletAddress: walletAddressUrl,
        incomingAmount,
        expiresAt,
        metadata
      } = request.body;

      const id = randomUUID();

      const pathName = pathNameFromWalletAddress(walletAddressUrl);

      const walletAddress = await palClient.resolveWalletAddressByAlias(
        null,
        pathName
      );

      if (!walletAddress) {
        throw new OpenPaymentsResourceServerRouteError(
          404,
          'Wallet address not found',
          'not_found'
        );
      }

      if (
        incomingAmount &&
        (incomingAmount.assetCode !== walletAddress.assetCode ||
          incomingAmount.assetScale !== walletAddress.assetScale)
      ) {
        throw new OpenPaymentsResourceServerRouteError(
          400,
          'incomingAmount asset does not match wallet address asset',
          'invalid_request'
        );
      }

      let paymentIntent: CreatePaymentIntentResult;
      try {
        paymentIntent = await paymentsClient.createPaymentIntent(
          id,
          walletAddress.id,
          pathName,
          incomingAmount ? Number(incomingAmount.value) : undefined,
          expiresAt,
          metadata
        );
      } catch (err) {
        if (httpStatusFromGrpcError(err) === 400) {
          throw new OpenPaymentsResourceServerRouteError(
            400,
            'Could not create incoming payment',
            'invalid_request'
          );
        }

        throw new OpenPaymentsResourceServerRouteError(
          500,
          'Could not create incoming payment',
          'internal_server_error'
        );
      }

      const streamCredentials = generateStreamCredentials(streamServer, {
        paymentIntentId: paymentIntent.id,
        assetCode: paymentIntent.assetCode,
        assetScale: paymentIntent.assetScale
      });
      const ilpAddress = await ilpAddressFor(
        request.grantClient,
        streamCredentials.ilpAddress,
        paymentIntent
      );

      const response: components['schemas']['incoming-payment-with-access-token'] =
        {
          ...toIncomingPaymentDetails(paymentIntent, openPaymentsUrl, metadata),
          methods: [
            {
              type: 'ilp',
              ilpAddress,
              sharedSecret: streamCredentials.sharedSecret
            }
          ]
        };

      return reply.status(201).send(response);
    }
  );

  server.get<{
    Params: { id: string };
    Reply:
      | components['schemas']['incoming-payment-with-access-token']
      | components['schemas']['incoming-payment-without-access-token']
      | components['schemas']['error-response'];
  }>(
    '/incoming-payments/:id',
    {
      preHandler: async (request, reply) => {
        // Without a token, we return a "public" incoming payment
        if (!request.headers['authorization']) {
          return;
        }

        await introspectToken(request, reply, {
          ...introspectionOpts,
          action: RequestAction.Read
        });
      }
    },
    async (request, reply) => {
      const { id } = request.params;

      let paymentIntent: GetPaymentIntentResult;
      try {
        paymentIntent = await paymentsClient.getPaymentIntent(id);
      } catch (err) {
        if (httpStatusFromGrpcError(err) === 404) {
          throw new OpenPaymentsResourceServerRouteError(
            404,
            'Incoming payment not found',
            'not_found'
          );
        }

        throw new OpenPaymentsResourceServerRouteError(
          500,
          'Could not get incoming payment',
          'internal_server_error'
        );
      }

      assertGrantIdentifierMatches(
        request,
        paymentIntent.receiverWalletAddress
      );

      const streamCredentials = generateStreamCredentials(streamServer, {
        paymentIntentId: paymentIntent.id,
        assetCode: paymentIntent.assetCode,
        assetScale: paymentIntent.assetScale
      });

      if (request.grantAccess) {
        const ilpAddress = await ilpAddressFor(
          request.grantClient,
          streamCredentials.ilpAddress,
          paymentIntent
        );
        const response: components['schemas']['incoming-payment-with-access-token'] =
          {
            ...toIncomingPaymentDetails(
              paymentIntent,
              openPaymentsUrl,
              paymentIntent.metadata
            ),
            methods: [
              {
                type: 'ilp',
                ilpAddress,
                sharedSecret: streamCredentials.sharedSecret
              }
            ]
          };
        return reply.status(200).send(response);
      } else {
        const response: components['schemas']['incoming-payment-without-access-token'] =
          {
            ...toIncomingPaymentBase(paymentIntent, openPaymentsUrl),
            authServer: openPaymentsAuthServiceUrl,
            methods: [
              {
                type: 'ilp',
                ilpAddress: streamCredentials.ilpAddress,
                sharedSecret: streamCredentials.sharedSecret
              }
            ]
          };

        return reply.status(200).send(response);
      }
    }
  );

  server.get<{
    Querystring: {
      'wallet-address': string;
      cursor?: string;
      first?: string;
      last?: string;
    };
  }>(
    '/incoming-payments',
    {
      preHandler: async (request, reply) =>
        await introspectToken(request, reply, {
          ...introspectionOpts,
          action: RequestAction.List,
          identifier: request.query['wallet-address']
        })
    },
    async (request, reply) => {
      const walletAddressUrl = request.query['wallet-address'];

      if (!walletAddressUrl) {
        throw new OpenPaymentsResourceServerRouteError(
          400,
          "Missing required query parameter 'wallet-address'",
          'invalid_request'
        );
      }

      const pathName = pathNameFromWalletAddress(walletAddressUrl);

      const walletAddress = await palClient.resolveWalletAddressByAlias(
        null,
        pathName
      );

      if (!walletAddress) {
        return reply.status(200).send({
          pagination: { hasNextPage: false, hasPreviousPage: false },
          result: []
        });
      }

      try {
        // Open Payments does not expose a sort order, so it is pinned here
        // rather than inherited from the payments-side default. This ensures
        // consistency with Rafiki.
        const page = await paymentsClient.getPaymentIntentsPage({
          sortOrder: 'desc',
          walletAddressId: walletAddress.id,
          cursor: request.query.cursor,
          first:
            request.query.first != null
              ? Number(request.query.first)
              : undefined,
          last:
            request.query.last != null ? Number(request.query.last) : undefined
        });

        return reply.status(200).send({
          pagination: page.pagination,
          result: page.items.map((item) =>
            toIncomingPaymentDetails(item, openPaymentsUrl, item.metadata)
          )
        });
      } catch (err) {
        if (httpStatusFromGrpcError(err) === 400) {
          throw new OpenPaymentsResourceServerRouteError(
            400,
            'Could not list incoming payments',
            'invalid_request'
          );
        }

        throw new OpenPaymentsResourceServerRouteError(
          500,
          'Could not list incoming payments',
          'internal_server_error'
        );
      }
    }
  );

  server.post<{
    Params: { id: string };
    Reply:
      | components['schemas']['incoming-payment']
      | components['schemas']['error-response'];
  }>(
    '/incoming-payments/:id/complete',
    {
      preHandler: async (request, reply) =>
        await introspectToken(request, reply, {
          ...introspectionOpts,
          action: RequestAction.Complete
        })
    },
    async (request, reply) => {
      const { id } = request.params;

      // Check the grant's wallet address scope before completing.
      if (request.grantAccess?.identifier) {
        let existing: GetPaymentIntentResult;
        try {
          existing = await paymentsClient.getPaymentIntent(id);
        } catch (err) {
          if (httpStatusFromGrpcError(err) === 404) {
            throw new OpenPaymentsResourceServerRouteError(
              404,
              'Incoming payment not found',
              'not_found'
            );
          }

          throw new OpenPaymentsResourceServerRouteError(
            500,
            'Could not get incoming payment',
            'internal_server_error'
          );
        }
        assertGrantIdentifierMatches(request, existing.receiverWalletAddress);
      }

      let paymentIntent: CompletePaymentIntentResult;
      try {
        paymentIntent = await paymentsClient.completePaymentIntent(id);
      } catch (err) {
        const httpStatus = httpStatusFromGrpcError(err);

        if (httpStatus === 404) {
          throw new OpenPaymentsResourceServerRouteError(
            404,
            'Incoming payment not found',
            'not_found'
          );
        }

        if (httpStatus === 400 || httpStatus === 409) {
          throw new OpenPaymentsResourceServerRouteError(
            400,
            'Could not complete incoming payment',
            'invalid_request'
          );
        }

        throw new OpenPaymentsResourceServerRouteError(
          500,
          'Could not complete incoming payment',
          'internal_server_error'
        );
      }

      const response: components['schemas']['incoming-payment'] =
        toIncomingPaymentDetails(paymentIntent, openPaymentsUrl);

      return reply.status(200).send(response);
    }
  );
}
