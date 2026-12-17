import crypto from 'crypto';
import { ILogger, IMessageProducer } from 'common-types-lib';
import {
  IPaymentSend,
  IPeerRepository,
  WakePaymentSendCmd
} from 'ilp-domain-lib';

export type PaymentSendTimerConfig = {
  /** How often it looks for sends waiting on the clock. */
  intervalMs: number;
  /** Most sends it wakes per look; the rest wait for the next. */
  limit: number;
  /**
   * How long it leaves a send it woke, still due at the same time, before
   * waking it again: the wake-up may wait behind other commands. A send due
   * at another time since, having moved on, is woken at once. Default 5 s.
   */
  cooldownMs?: number;
};

const DEFAULT_COOLDOWN_MS = 5_000;

/**
 * Wakes payment sends that wait on the clock (RZB-2): a send backing off
 * after a temporary error or a timeout, one with a lost packet, and one past
 * its deadline, which then ends partly paid. Nothing else moves such a send
 * on, since no answer is on its way to it.
 *
 * It wakes the longest due first, and leaves a send it woke for a few
 * seconds, so that while the consumer is behind it doesn't wake the same
 * sends every look while the rest wait. Every instance runs one. A send
 * woken twice is woken once in effect: the aggregate sends only what the
 * send can send at the time.
 */
export class PaymentSendTimer {
  private _timer: NodeJS.Timeout | null = null;
  private _checking = false;
  // Each send last woken, by payment id: when, and the time it was due.
  private readonly _woken = new Map<string, { at: number; due?: number }>();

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
      const cooldownMs = this._config.cooldownMs ?? DEFAULT_COOLDOWN_MS;
      for (const [paymentId, woken] of this._woken) {
        if (now.getTime() - woken.at >= cooldownMs) {
          this._woken.delete(paymentId);
        }
      }
      const leftAlone = (send: IPaymentSend) => {
        const woken = this._woken.get(send.paymentId);
        return woken !== undefined && woken.due === send.wakeAt?.getTime();
      };
      // Enough to fill the limit past the sends still left alone.
      const due = await this._repo.fetchWakeablePaymentSends(
        now,
        this._config.limit + this._woken.size
      );
      const sends = due
        .filter((send) => !leftAlone(send))
        .slice(0, this._config.limit);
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
      for (const send of sends) {
        this._woken.set(send.paymentId, {
          at: now.getTime(),
          due: send.wakeAt?.getTime()
        });
      }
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
