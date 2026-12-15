import { ISpcAccount, ISpcAccountService } from '../../../src/grant/interfaces';

export class MockSpcAccountService implements ISpcAccountService {
  private _accounts: Map<string, ISpcAccount> = new Map();

  setAccount(walletAddress: string, account: ISpcAccount): void {
    this._accounts.set(walletAddress, account);
  }

  async getSpcAccount(url: string): Promise<ISpcAccount | undefined> {
    return this._accounts.get(url);
  }
}
