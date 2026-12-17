import { Any as PbAny } from 'google-protobuf/google/protobuf/any_pb';
import { ProtoBufBaseStateEventSerializer } from 'implementations-lib';
import { LedgerTransferRefusedStatePayload } from 'pal-domain-lib';
import { PbLedgerTransferRefusedStatePayload } from '../../../proto_generated';

// A check-and-reserve refused for low liquidity (RHY-300).
export class LedgerTransferRefusedStateEventSerde extends ProtoBufBaseStateEventSerializer<LedgerTransferRefusedStatePayload> {
  protected _payloadPbClassName = 'PbLedgerTransferRefusedStatePayload';
  msgName = 'LedgerTransferRefusedStateEvent';

  protected _serializePayload(
    payload: LedgerTransferRefusedStatePayload
  ): Uint8Array {
    const pbPayload = new PbLedgerTransferRefusedStatePayload();
    pbPayload.setTransferId(payload.transferId);
    pbPayload.setPeerId(payload.peerId);
    pbPayload.setAmount(payload.amount);
    pbPayload.setAmountScale(payload.amountScale);
    pbPayload.setTimestamp(payload.timestamp);
    return pbPayload.serializeBinary();
  }

  protected _deserializePayload(
    pbAny: PbAny,
    msgName: string
  ): LedgerTransferRefusedStatePayload {
    const pbPayload = pbAny.unpack<PbLedgerTransferRefusedStatePayload>(
      PbLedgerTransferRefusedStatePayload.deserializeBinary,
      msgName
    );
    if (!pbPayload) throw new Error('No payload found in message');

    return {
      transferId: pbPayload.getTransferId(),
      peerId: pbPayload.getPeerId(),
      amount: pbPayload.getAmount(),
      amountScale: pbPayload.getAmountScale(),
      timestamp: pbPayload.getTimestamp()
    };
  }
}
