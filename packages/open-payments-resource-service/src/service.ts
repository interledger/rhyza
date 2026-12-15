'use strict';

import Fastify, { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { trustProxy } from './trust-proxy';
import { PalClient } from 'pal-client-lib';
import { PaymentsClient } from 'payments-client-lib';
import { AuthClient } from 'auth-client-lib';
import { createStreamServer, requireStreamServerSecret } from 'ilp-client-lib';
import { walletAddressRoutes } from './routes/wallet-addresses.js';
import { incomingPaymentRoutes } from './routes/incoming-payments.js';
import { outgoingPaymentRoutes } from './routes/outgoing-payments.js';

import resourceServerOpenApiJsonSchema from '../../../open-payments-specifications/json/resource-server.json';
import { createErrorHandler } from './errors.js';
import { allowEmptyJsonBody } from './utils.js';
import { quoteRoutes } from './routes/quotes.js';

import { FastifyOpenApiValidator } from './validator.js';
import crypto from 'crypto';
import { ILogger } from 'common-types-lib';
import { isValidIlpAddress } from 'ilp-public-types-lib';
import { PinoLogger } from 'implementations-lib';
import {
  addressExchangeConfig,
  AddressExchangeConfig,
  createAddressExchange
} from './address-exchange.js';

const BC_NAME = 'OPEN_PAYMENTS';
const APP_NAME = `${BC_NAME}_API_SVC`;
const INSTANCE_ID = `${APP_NAME}_${crypto.randomUUID()}`;

const PORT = parseInt(process.env['PORT'] || '3002', 10);
const HOST = process.env['HOST'] || '0.0.0.0';
const PAL_GRPC_URL = process.env['PAL_GRPC_URL'] || 'localhost:50051';
const PAYMENTS_GRPC_URL = process.env['PAYMENTS_GRPC_URL'] || 'localhost:50052';
const AUTH_GRPC_URL = process.env['AUTH_GRPC_URL'] || 'localhost:50054';
const OPEN_PAYMENTS_RESOURCE_SERVICE_URL =
  process.env['OPEN_PAYMENTS_RESOURCE_SERVICE_URL'] || 'localhost:3002';
const OPEN_PAYMENTS_AUTH_SERVICE_URL =
  process.env['OPEN_PAYMENTS_AUTH_SERVICE_URL'] || 'localhost:3002';

const ILP_ADDRESS = process.env['ILP_ADDRESS'] || 'private.rhyza';

export class OpenPaymentsResourceServer {
  private static logger: ILogger;
  private static server: FastifyInstance;
  private static palClient: PalClient;
  private static paymentsClient: PaymentsClient;
  private static authClient: AuthClient;

  static async start(): Promise<void> {
    this.logger = new PinoLogger({
      bcName: BC_NAME,
      appName: APP_NAME,
      instanceId: INSTANCE_ID
    });

    if (!isValidIlpAddress(ILP_ADDRESS)) {
      const message = `ILP_ADDRESS is not a valid ILP address: ${ILP_ADDRESS}`;
      this.logger.error(message);
      throw new Error(message);
    }

    let exchangeConfig: AddressExchangeConfig | null;
    try {
      exchangeConfig = addressExchangeConfig();
    } catch (err) {
      this.logger.error((err as Error).message);
      throw err;
    }
    if (exchangeConfig) {
      this.logger.info(
        `the address-exchange hook is on, with a ${exchangeConfig.timeoutMs} ms timeout`
      );
    }

    let serverSecret: Buffer;
    try {
      serverSecret = requireStreamServerSecret();
    } catch (err) {
      this.logger.error((err as Error).message);
      throw err;
    }

    this.palClient = new PalClient(PAL_GRPC_URL);
    await this.palClient.init();
    console.log(`Connected to PAL service at ${PAL_GRPC_URL}`);

    this.paymentsClient = new PaymentsClient(
      PAYMENTS_GRPC_URL,
      5_000,
      OPEN_PAYMENTS_RESOURCE_SERVICE_URL
    );
    await this.paymentsClient.init();
    console.log(`Connected to Payments service at ${PAYMENTS_GRPC_URL}`);

    this.authClient = new AuthClient(AUTH_GRPC_URL);
    await this.authClient.init();
    console.log(`Connected to Auth service at ${AUTH_GRPC_URL}`);

    this.server = Fastify({
      trustProxy: trustProxy(),
      // If logger is not a PinoLogger, enable Fastify's default logging
      logger: PinoLogger.isPinoLogger(this.logger) ? undefined : true,
      loggerInstance: PinoLogger.isPinoLogger(this.logger)
        ? (this.logger.internalLogger as FastifyBaseLogger)
        : undefined
    });

    const validator = new FastifyOpenApiValidator(
      resourceServerOpenApiJsonSchema
    );

    validator.addFormat('uint64', {
      validate: (data: string) => {
        try {
          const value = BigInt(data);
          return value >= BigInt(0);
        } catch {
          return false;
        }
      }
    });
    this.server.setValidatorCompiler(({ schema }) => validator.compile(schema));

    this.server.setErrorHandler(createErrorHandler(this.logger));
    this.server.decorateRequest('grantAccess', null);
    this.server.decorateRequest('grantId', null);
    this.server.decorateRequest('grantSpentAmounts', null);
    this.server.decorateRequest('grantClient', null);

    allowEmptyJsonBody(this.server);

    this.server.register(incomingPaymentRoutes, {
      palClient: this.palClient,
      paymentsClient: this.paymentsClient,
      authClient: this.authClient,
      openPaymentsUrl: OPEN_PAYMENTS_RESOURCE_SERVICE_URL,
      openPaymentsAuthServiceUrl: OPEN_PAYMENTS_AUTH_SERVICE_URL,
      streamServer: createStreamServer({
        serverSecret,
        serverAddress: ILP_ADDRESS
      }),
      addressExchange: exchangeConfig
        ? createAddressExchange(exchangeConfig, this.logger)
        : null
    });

    this.server.register(outgoingPaymentRoutes, {
      palClient: this.palClient,
      paymentsClient: this.paymentsClient,
      authClient: this.authClient,
      openPaymentsUrl: OPEN_PAYMENTS_RESOURCE_SERVICE_URL,
      openPaymentsAuthServiceUrl: OPEN_PAYMENTS_AUTH_SERVICE_URL
    });

    this.server.register(quoteRoutes, {
      palClient: this.palClient,
      paymentsClient: this.paymentsClient,
      authClient: this.authClient,
      openPaymentsUrl: OPEN_PAYMENTS_RESOURCE_SERVICE_URL,
      openPaymentsAuthServiceUrl: OPEN_PAYMENTS_AUTH_SERVICE_URL
    });

    this.server.register(walletAddressRoutes, {
      palClient: this.palClient,
      openPaymentsResourceServiceUrl: OPEN_PAYMENTS_RESOURCE_SERVICE_URL,
      openPaymentsAuthServiceUrl: OPEN_PAYMENTS_AUTH_SERVICE_URL
    });

    await this.server.listen({ port: PORT, host: HOST });
    console.log(
      `Open Payments Resource Server API listening on ${HOST}:${PORT}`
    );
  }

  static async stop(): Promise<void> {
    await this.server?.close();
    await this.palClient?.disconnect();
    await this.paymentsClient?.disconnect();
    await this.authClient?.disconnect();
  }
}
