import crypto from 'crypto';
import { ILogger, IMessageProducer } from 'common-types-lib';
import { IPeerRepository, WakePaymentSendCmd } from 'ilp-domain-lib';

export type PaymentSendTimerConfig = {
  /** How often it looks for sends waiting on the clock. */
  intervalMs: number;
  /** Most sends it wakes per look; the rest wait for the next. */
  limit: number;
};

/**
 * Wakes payment sends that wait on the clock (RZB-2): a send backing off
 * after a temporary error or a timeout, and a send past its deadline, which
 * then ends partly paid. Nothing else moves such a send on, since no packet
 * of it is in flight to be answered.
 *
 * Every instance runs one. A send woken twice is woken once in effect: the
 * aggregate sends only what the send can send at the time.
 */
export class PaymentSendTimer {
  private _timer: NodeJS.Timeout | null = null;
  private _checking = false;

  constructor(
    private readonly _repo: Pick<IPeerRepository, 'fetchWakeablePaymentSends'>,
    private readonly _msgProducer: IMessageProducer,
    private readonly _logger: ILogger,
    private readonly _config: PaymentSendTimerConfig
  ) {}

  start(): void {
    this._timer = setInterval(() => {
      void this.check(new Date());
    }, this._config.intervalMs);
    this._logger.info(
      `${this.constructor.name} started - interval ${this._config.intervalMs}ms`
    );
  }

  stop(): void {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  async check(now: Date): Promise<void> {
    // A slow look isn't overlapped by the next one.
    if (this._checking) return;
    this._checking = true;
    try {
      const sends = await this._repo.fetchWakeablePaymentSends(
        now,
        this._config.limit
      );
      if (sends.length === 0) return;
      const requestId = crypto.randomUUID();
      await this._msgProducer.send(
        sends.map(
          (send) =>
            new WakePaymentSendCmd(
              {
                peerId: send.peerId,
                paymentIntentId: send.paymentIntentId,
                paymentId: send.paymentId
              },
              requestId
            )
        )
      );
    } catch (err) {
      // The next look tries again.
      this._logger.error(
        `Payment send timer failed: ${(err as Error).message}`
      );
    } finally {
      this._checking = false;
    }
  }
}
