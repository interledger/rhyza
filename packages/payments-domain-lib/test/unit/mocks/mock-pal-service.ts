import {
  IFxRateRequest,
  IPalService,
  IPeer,
  IWalletAddress
} from '../../../src/payment-intent/interfaces';

export class MockPalService implements IPalService {
  private _walletAddresses: Map<string, IWalletAddress> = new Map();
  private _peersById: Map<string, IPeer> = new Map();

  addWalletAddress(wallet: IWalletAddress): void {
    this._walletAddresses.set(wallet.id, wallet);
  }

  setPeerById(peer: IPeer): void {
    this._peersById.set(peer.peerId, peer);
  }

  async getWalletAddresses(ids: string[]): Promise<IWalletAddress[]> {
    const results: IWalletAddress[] = [];
    for (const id of ids) {
      const w = this._walletAddresses.get(id);
      if (w) results.push(w);
    }
    return results;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async getPeerForIlpDestination(_destination: string): Promise<IPeer | null> {
    return { peerId: 'peer-1', assetCode: 'USD', assetScale: 2 };
  }

  async getPeerById(peerId: string): Promise<IPeer | null> {
    return (
      this._peersById.get(peerId) ?? { peerId, assetCode: 'USD', assetScale: 2 }
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async getRates(_request: IFxRateRequest): Promise<number | null> {
    return 1;
  }
}
