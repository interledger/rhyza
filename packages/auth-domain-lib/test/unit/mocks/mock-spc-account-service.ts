import { ISpcAccount, ISpcAccountService } from '../../../src/grant/interfaces';

export class MockSpcAccountService implements ISpcAccountService {
  private _accounts: Map<string, ISpcAccount> = new Map();

  setAccount(walletAddress: string, account: ISpcAccount): void {
    this._accounts.set(walletAddress, account);
  }

  private _payeeNames: Map<string, string> = new Map();

  setPayeeName(receiver: string, name: string): void {
    this._payeeNames.set(receiver, name);
  }

  async getPayeeName(receiver: string): Promise<string | undefined> {
    return this._payeeNames.get(receiver);
  }

  async getSpcAccount(url: string): Promise<ISpcAccount | undefined> {
    return this._accounts.get(url);
  }
}
