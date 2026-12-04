import { NotificationType, INotification } from 'notifications-domain-lib';
import {
  PaymentIntentCreatedPayload,
  PaymentIntentCompletedPayload,
  PaymentCreatedPayload,
  PaymentCompletedPayload,
  PaymentFailedPayload
} from 'payments-public-types-lib';

type PaymentIntentPayload =
  | PaymentIntentCreatedPayload
  | PaymentIntentCompletedPayload;
type PaymentPayload =
  | PaymentCreatedPayload
  | PaymentCompletedPayload
  | PaymentFailedPayload;

// The auth BC's CardAuthorizationRequestedEvent payload.
interface CardAuthorizationRequestedPayload {
  id: string;
  identifier?: string;
  client?: unknown;
  limits: {
    receiver: string;
    receiveAmount: bigint | string;
    assetCode: string;
    assetScale: number;
  };
  cardAuthorization: {
    tlvData: string;
    requestId: string;
    pinBlock?: string;
    pwk?: { key: string; kvc: string; iv: string };
  };
  cardAuthorizationDeadline: string;
}

// The auth BC's CardAuthorizationFailedEvent payload.
interface CardAuthorizationFailedPayload {
  grantId: string;
  errorName: string;
  message: string;
  identifier?: string;
  client: string;
  cardAuthorization?: { requestId: string; tlvData?: string };
}

export function notificationToWebhookBody(notification: INotification) {
  return {
    id: notification.id,
    type: notification.type,
    data: getWebhookData(notification.type, notification.data)
  };
}

function getWebhookData(type: NotificationType, data: Record<string, unknown>) {
  switch (type) {
    case NotificationType.PaymentIntentCreated:
    case NotificationType.PaymentIntentCompleted: {
      const paymentIntentData = data as PaymentIntentPayload;
      return {
        id: paymentIntentData.id,
        walletAddressId: paymentIntentData.receiverWalletAddressId,
        createdAt: paymentIntentData.createdAt,
        expiresAt: paymentIntentData.expiresAt,
        receivedAmount: {
          value: paymentIntentData.receivedAmount,
          assetCode: paymentIntentData.assetCode,
          assetScale: paymentIntentData.assetScale
        },
        ...(paymentIntentData.incomingAmount && {
          incomingAmount: {
            value: paymentIntentData.incomingAmount,
            assetCode: paymentIntentData.assetCode,
            assetScale: paymentIntentData.assetScale
          }
        }),
        state: paymentIntentData.state,
        ...(paymentIntentData.metadata && {
          metadata: paymentIntentData.metadata
        })
      };
    }

    case NotificationType.PaymentCreated:
    case NotificationType.PaymentCompleted:
    case NotificationType.PaymentFailed: {
      const paymentData = data as PaymentPayload;
      const basePayment = {
        id: paymentData.id,
        paymentIntentId: paymentData.paymentIntentId,
        walletAddressId: paymentData.senderWalletAddressId,
        createdAt: paymentData.createdAt,
        debitAmount: {
          value: paymentData.debitAmount,
          assetCode: paymentData.assetCode,
          assetScale: paymentData.assetScale
        },
        sentAmount: {
          value: paymentData.sentAmount,
          assetCode: paymentData.assetCode,
          assetScale: paymentData.assetScale
        },
        receiveAmount: {
          value: paymentData.receiveAmount,
          assetCode: paymentData.receiveAssetCode,
          assetScale: paymentData.receiveAssetScale
        },
        state: paymentData.state,
        ...(paymentData.grantId && { grantId: paymentData.grantId }),
        ...('metadata' in paymentData &&
          paymentData.metadata && {
            metadata: paymentData.metadata
          })
      };
      if (type === NotificationType.PaymentCreated) {
        return {
          ...basePayment,
          paymentIntentRemoteUrl: (data as PaymentCreatedPayload)
            .paymentIntentRemoteUrl
        };
      }
      if ('reason' in paymentData && paymentData.reason) {
        return { ...basePayment, failReason: paymentData.reason };
      }
      return basePayment;
    }

    case NotificationType.GrantRevoked: {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { revokedBy, ...grantData } = data;
      return grantData;
    }

    case NotificationType.CardAuthorizationRequested: {
      const cardData = data as unknown as CardAuthorizationRequestedPayload;
      return {
        id: cardData.id,
        identifier: cardData.identifier,
        client: cardData.client,
        limits: {
          receiver: cardData.limits.receiver,
          receiveAmount: {
            value: String(cardData.limits.receiveAmount),
            assetCode: cardData.limits.assetCode,
            assetScale: cardData.limits.assetScale
          }
        },
        cardAuthorization: cardData.cardAuthorization,
        cardAuthorizationDeadline: cardData.cardAuthorizationDeadline
      };
    }

    case NotificationType.CardAuthorizationFailed: {
      const failedData = data as unknown as CardAuthorizationFailedPayload;
      return {
        errorName: failedData.errorName,
        message: failedData.message,
        identifier: failedData.identifier,
        client: failedData.client,
        ...(failedData.cardAuthorization && {
          cardAuthorization: {
            requestId: failedData.cardAuthorization.requestId,
            tlvData: failedData.cardAuthorization.tlvData
          }
        })
      };
    }

    default:
      return {};
  }
}
