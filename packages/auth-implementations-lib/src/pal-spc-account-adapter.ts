import { ISpcAccount, ISpcAccountService } from 'auth-domain-lib';
import { ILogger } from 'common-types-lib';
import { PalClient, pathNameFromWalletAddress } from 'pal-client-lib';
import { PaymentsClient } from 'payments-client-lib';

/** Lookups return undefined when they fail, so that the grant can still use the redirect. */
export class PalSpcAccountAdapter implements ISpcAccountService {
  private readonly _openPaymentsUrl: string;

  /** @param openPaymentsUrl - Base URL of this instance's Open Payments resource server. */
  constructor(
    private _palClient: Pick<
      PalClient,
      'resolveWalletAddressByAlias' | 'getWalletAddressPasskeys'
    >,
    private _paymentsClient: Pick<PaymentsClient, 'getPaymentIntent'>,
    openPaymentsUrl: string,
    private _logger: ILogger
  ) {
    this._openPaymentsUrl = openPaymentsUrl.replace(/\/$/, '');
  }

  async getSpcAccount(
    walletAddressUrl: string
  ): Promise<ISpcAccount | undefined> {
    try {
      // Outgoing payments are created for the wallet address without a domain,
      // so only offer SPC for wallet addresses on this server: otherwise the
      // passkeys could belong to another wallet than the one that pays.
      const { host } = new URL(walletAddressUrl);
      if (host !== new URL(this._openPaymentsUrl).host) return undefined;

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
        assetCode: wallet.assetCode,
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

  async getPayeeName(receiver: string): Promise<string | undefined> {
    const prefix = `${this._openPaymentsUrl}/incoming-payments/`;
    if (!receiver.startsWith(prefix)) return undefined;

    try {
      const { receiverWalletAddress } =
        await this._paymentsClient.getPaymentIntent(
          receiver.slice(prefix.length)
        );
      const wallet = await this._palClient.resolveWalletAddressByAlias(
        null,
        pathNameFromWalletAddress(receiverWalletAddress)
      );
      return wallet?.publicName || undefined;
    } catch (err) {
      this._logger.error(err, `Failed to get the payee name of ${receiver}`);
      return undefined;
    }
  }
}
