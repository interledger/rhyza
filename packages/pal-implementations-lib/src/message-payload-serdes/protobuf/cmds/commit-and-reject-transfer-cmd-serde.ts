import { Any as PbAny } from 'google-protobuf/google/protobuf/any_pb';
import { ProtoBufBaseCommandSerializer } from 'implementations-lib';
import {
  CommitOrRejectTransferCmdPayload,
  RejectTransferCmdPayload
} from 'pal-domain-lib';
import { PbCommitOrRejectCmdPayload } from '../../../proto_generated';

function toPb(payload: CommitOrRejectTransferCmdPayload) {
  const pbPayload = new PbCommitOrRejectCmdPayload();
  pbPayload.setRequestId(payload.requestId);
  pbPayload.setPaymentId(payload.paymentId);
  pbPayload.setPaymentIntentId(payload.paymentIntentId);
  pbPayload.setTransferId(payload.transferId);
  pbPayload.setTransferDirection(payload.transferDirection);
  return pbPayload;
}

function fromPb(pbAny: PbAny, msgName: string) {
  const pbPayload = pbAny.unpack<PbCommitOrRejectCmdPayload>(
    PbCommitOrRejectCmdPayload.deserializeBinary,
    msgName
  );
  if (!pbPayload) throw new Error('No payload found in message');

  const payload: CommitOrRejectTransferCmdPayload = {
    requestId: pbPayload.getRequestId(),
    paymentId: pbPayload.getPaymentId(),
    paymentIntentId: pbPayload.getPaymentIntentId(),
    transferId: pbPayload.getTransferId(),
    transferDirection: pbPayload.getTransferDirection() as
      | 'INCOMING'
      | 'OUTGOING'
  };
  return { pbPayload, payload };
}

export class CommitTransferCmdSerde extends ProtoBufBaseCommandSerializer<CommitOrRejectTransferCmdPayload> {
  protected _payloadPbClassName = 'PbCommitOrRejectCmdPayload';
  msgName = 'CommitTransferCmd';

  protected _serializePayload(
    payload: CommitOrRejectTransferCmdPayload
  ): Uint8Array {
    return toPb(payload).serializeBinary();
  }

  protected _deserializePayload(
    pbAny: PbAny,
    msgName: string
  ): CommitOrRejectTransferCmdPayload {
    return fromPb(pbAny, msgName).payload;
  }
}

// A reject may keep the part of the transfer that was sent (RZB-2). Without
// it here, a protobuf reject would release money that was already sent.
export class RejectTransferCmdSerde extends ProtoBufBaseCommandSerializer<RejectTransferCmdPayload> {
  protected _payloadPbClassName = 'PbCommitOrRejectCmdPayload';
  msgName = 'RejectTransferCmd';

  protected _serializePayload(payload: RejectTransferCmdPayload): Uint8Array {
    const pbPayload = toPb(payload);
    if (payload.keptAmount !== undefined) {
      pbPayload.setKeptAmount(payload.keptAmount);
    }
    if (payload.keptAmountScale !== undefined) {
      pbPayload.setKeptAmountScale(payload.keptAmountScale);
    }
    return pbPayload.serializeBinary();
  }

  protected _deserializePayload(
    pbAny: PbAny,
    msgName: string
  ): RejectTransferCmdPayload {
    const { pbPayload, payload } = fromPb(pbAny, msgName);
    return {
      ...payload,
      ...(pbPayload.hasKeptAmount() && {
        keptAmount: pbPayload.getKeptAmount()
      }),
      ...(pbPayload.hasKeptAmountScale() && {
        keptAmountScale: pbPayload.getKeptAmountScale()
      })
    };
  }
}
