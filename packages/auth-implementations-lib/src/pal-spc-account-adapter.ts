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
      // Wallet addresses on this server are stored without a domain.
      const { host, hostname } = new URL(walletAddressUrl);
      const isOwnHost = host === new URL(this._openPaymentsUrl).host;

      const wallet = await this._palClient.resolveWalletAddressByAlias(
        isOwnHost ? null : hostname,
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

  // TODO: an incoming payment on another server does not say which wallet
  // address it belongs to, so SPC is only offered for receivers on this one.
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
