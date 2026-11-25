'use strict';

import { v5 as uuidv5 } from 'uuid';
import {
  INotification,
  NotificationStatus,
  NotificationType
} from './interfaces';

const DEFAULT_MAX_ATTEMPTS = 3;

// Delivery attempts per notification type, when not the default.
// card_authorization.requested is sent once: the POS is waiting, and the
// client can replay the request.
export const NOTIFICATION_MAX_ATTEMPTS: Partial<
  Record<NotificationType, number>
> = {
  [NotificationType.CardAuthorizationRequested]: 1
};

export interface NotificationOptions {
  data?: Record<string, unknown>;
  attempts?: number;
  status?: NotificationStatus;
  createdAt?: Date;
  sentAt?: Date | null;
  maxAttempts?: number;
}
export class Notification implements INotification {
  private _id: string;
  private readonly _type: NotificationType;
  private readonly _data: Record<string, unknown>;
  readonly maxAttempts;
  private _attempts: number;
  private _status: NotificationStatus;
  private _createdAt: Date;
  private _sentAt: Date | null;
  private readonly _targetUrl: string;

  constructor(
    id: string,
    type: NotificationType,
    targetUrl: string,
    options: NotificationOptions = {}
  ) {
    this._id = id;
    this._type = type;

    const {
      data = {},
      attempts = 0,
      status = NotificationStatus.SENDING,
      createdAt = new Date(),
      sentAt = null,
      maxAttempts = NOTIFICATION_MAX_ATTEMPTS[type] ?? DEFAULT_MAX_ATTEMPTS
    } = options;

    this._data = data;
    this._attempts = attempts;
    this._status = status;
    this._createdAt = createdAt;
    this._sentAt = sentAt;
    this.maxAttempts = maxAttempts;
    this._targetUrl = targetUrl;
  }

  get id(): string {
    return this._id;
  }

  get data(): Record<string, unknown> {
    return this._data;
  }

  get attempts(): number {
    return this._attempts;
  }

  get status(): NotificationStatus {
    return this._status;
  }

  get createdAt(): Date {
    return this._createdAt;
  }

  get sentAt(): Date | null {
    return this._sentAt;
  }

  get type(): NotificationType {
    return this._type;
  }

  get targetUrl(): string {
    return this._targetUrl;
  }

  toObject(): INotification {
    return {
      id: this._id,
      type: this._type,
      data: this._data,
      attempts: this._attempts,
      status: this._status,
      maxAttempts: this.maxAttempts,
      createdAt: this._createdAt,
      sentAt: this._sentAt,
      targetUrl: this._targetUrl
    };
  }

  static fromObject(obj: INotification): Notification {
    return new Notification(obj.id, obj.type, obj.targetUrl, {
      data: obj.data,
      attempts: obj.attempts,
      status: obj.status,
      createdAt: obj.createdAt,
      sentAt: obj.sentAt,
      maxAttempts: obj.maxAttempts
    });
  }

  markAsSending(): void {
    this._status = NotificationStatus.SENDING;
  }

  markAsSent(): void {
    this._status = NotificationStatus.SENT;
    this._sentAt = new Date();
  }

  incrementAttempts(): void {
    this._attempts++;
  }

  markAsFailed(): void {
    this._status =
      this._attempts < this.maxAttempts
        ? NotificationStatus.PENDING_RETRY
        : NotificationStatus.FAILED;
  }
}

// The id of the notification that delivers a source event to one target URL.
// It is derived, not random, so a redelivered event maps to the same
// notification. Including the target URL gives each target its own id, so one
// event can fan out to several targets that are sent and retried on their own.
export function notificationId(
  sourceEventId: string,
  targetUrl: string
): string {
  return uuidv5(`${sourceEventId}:${targetUrl}`, uuidv5.URL);
}
