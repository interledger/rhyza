import { AdminApiClient, createAdminClient } from 'admin-client-lib';
import Fastify, {
  FastifyInstance,
  FastifyReply,
  FastifyRequest
} from 'fastify';
import { NotificationType } from 'notifications-domain-lib';
import { RATES } from './rates-data';
import { ResponseError } from 'admin-client-lib/dist/generated';

const HOST = process.env['HOST'] || '0.0.0.0';
const PORT = parseInt(process.env['PORT'] || '3000', 10);
const ADMIN_URL = process.env['ADMIN_URL'] || '127.0.0.1:3001';

const ACCEPT_RATES_ENDSWITH_MATCH =
  !!process.env['ACCEPT_RATES_ENDSWITH_MATCH'];

interface Webhook {
  id: string;
  type: NotificationType;
  data: Record<string, unknown>;
}

// Received webhooks are kept so the e2e tests can read them back. Only the
// latest are kept, so a long-running mock doesn't grow without limit.
const MAX_RECORDED_WEBHOOKS = 1_000;

class WebhookRecorder {
  private readonly webhooks: Webhook[] = [];

  record(webhook: Webhook): void {
    this.webhooks.push(webhook);
    if (this.webhooks.length > MAX_RECORDED_WEBHOOKS) {
      this.webhooks.shift();
    }
  }

  list(type?: string): Webhook[] {
    return type
      ? this.webhooks.filter((webhook) => webhook.type === type)
      : this.webhooks;
  }
}

class WebhookServiceError extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

export class MockWebhookIntegrationService {
  private static server: FastifyInstance;
  private static adminClient: AdminApiClient;
  private static webhooks = new WebhookRecorder();
  public static async start() {
    this.adminClient = createAdminClient(ADMIN_URL);
    this.server = Fastify({ logger: true });

    this.server.get('/healthz', async () => {
      return { status: 'ok', timestamp: new Date().toISOString() };
    });

    this.server.post<{ Body: Webhook }>('/webhooks', async (request, reply) => {
      try {
        console.log('Webhook received:', request.body);
        this.webhooks.record(request.body);
        await this.handleWebhook(request.body);
        reply
          .code(200)
          .send('Webhook ' + request.body.type + ' processed successfully');
      } catch (err) {
        console.error(err);
        if (err instanceof WebhookServiceError) {
          reply.code(err.code).send(err.message);
        } else {
          reply.code(500).send('Internal server error');
        }
      }
    });

    this.server.get<{ Querystring: { type?: string } }>(
      '/webhooks',
      async (request) => this.webhooks.list(request.query.type)
    );

    // ASE Rates mock handler
    this.server.get('/rates', this.handleGetRates.bind(this));

    await this.server.listen({ host: HOST, port: PORT });
  }

  private static async handleWebhook(webhook: Webhook) {
    switch (webhook.type) {
      case NotificationType.PaymentCreated:
        console.log('Webhook received:', webhook);
        await this.handlePaymentCreatedWebhook(webhook);
        break;
      case NotificationType.PaymentIntentCreated:
      case NotificationType.PaymentIntentCompleted:
      case NotificationType.PaymentCompleted:
      case NotificationType.PaymentFailed:
      case NotificationType.GrantRevoked:
      case NotificationType.CardAuthorizationRequested:
      case NotificationType.CardAuthorizationFailed:
        console.log('Webhook received:', webhook);
        break;
      default: {
        const errorMessage = `Webhook type ${webhook.type} is not supported`;
        throw new WebhookServiceError(errorMessage, 400);
      }
    }
  }

  private static async handlePaymentCreatedWebhook(webhook: Webhook) {
    const payload = webhook.data;
    if (!webhook.id) {
      throw new WebhookServiceError('Created payment id is missing', 400);
    }
    if (
      !payload.paymentIntentId ||
      typeof payload.paymentIntentId !== 'string'
    ) {
      throw new WebhookServiceError('Payment intent id is missing', 400);
    }
    if (!payload.id || typeof payload.id !== 'string') {
      throw new WebhookServiceError('Payment id is missing', 400);
    }

    try {
      await this.adminClient.payments.approvePayment(
        payload.paymentIntentId,
        payload.id
      );
      console.log(`Payment ${payload.id} approved successfully`);
    } catch (err) {
      if (err instanceof ResponseError) {
        const detail = (await err.response
          .json()
          .catch(() => err.response.statusText)) as Record<string, unknown>;

        throw new WebhookServiceError(
          `Failed to approve payment ${payload.id}: ${detail.error}`,
          err.response.status
        );
      }
      throw err;
    }
  }

  private static async handleGetRates(
    request: FastifyRequest<{ Querystring: { base: string; peerId?: string } }>,
    reply: FastifyReply
  ): Promise<void> {
    const baseParam = request.query.base;
    const peerParam = request.query.peerId;

    if (!baseParam) {
      reply.status(400).send('Missing mandatory query parameter: "base"');
      return;
    }

    const rate = RATES.find(
      (r) =>
        ((ACCEPT_RATES_ENDSWITH_MATCH && baseParam.endsWith(r.base)) ||
          baseParam === r.base) &&
        (!peerParam ||
          (ACCEPT_RATES_ENDSWITH_MATCH &&
            r.peerId &&
            peerParam.endsWith(r.peerId)) ||
          peerParam === r.peerId)
    );
    if (!rate) {
      reply.status(404).send('Rate not found');
      return;
    }

    reply.send({
      base: baseParam,
      rates: rate.rates,
      mockedAt: new Date().toISOString()
    });
  }

  static async stop(): Promise<void> {
    await this.server?.close();
  }
}
