import { ISpcAccount, ISpcAccountService } from 'auth-domain-lib';
import { ILogger } from 'common-types-lib';
import { PalClient, pathNameFromWalletAddress } from 'pal-client-lib';

export class PalSpcAccountAdapter implements ISpcAccountService {
  constructor(
    private _palClient: Pick<
      PalClient,
      'resolveWalletAddressByAlias' | 'getWalletAddressPasskeys'
    >,
    private _logger: ILogger
  ) {}

  // Returns undefined when PAL fails, so that the grant can still use the
  // redirect.
  async getSpcAccount(
    walletAddressUrl: string
  ): Promise<ISpcAccount | undefined> {
    try {
      const wallet = await this._palClient.resolveWalletAddressByAlias(
        null,
        pathNameFromWalletAddress(walletAddressUrl)
      );
      if (!wallet?.isActive) return undefined;

      const passkeys = await this._palClient.getWalletAddressPasskeys(
        wallet.id
      );

      return {
        displayName: wallet.publicName,
        passkeys: passkeys
          .filter((passkey) => !passkey.revoked)
          .map(({ credentialId, rpId, publicKey }) => ({
            credentialId,
            rpId,
            publicKey
          }))
      };
    } catch (err) {
      this._logger.error(err, `Failed to get passkeys of ${walletAddressUrl}`);
      return undefined;
    }
  }
}
