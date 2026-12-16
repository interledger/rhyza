import {
  IPalWalletAddressDto,
  IPalWalletAddressKeyDto,
  IPalWalletAddressPasskeyDto
} from 'pal-public-types-lib';

// A wallet address whose keys have been loaded from the key store.
export type IPalWalletAddressWithKeysDto = IPalWalletAddressDto & {
  keys: IPalWalletAddressKeyDto[];
};

// A wallet address whose passkeys have been loaded from the passkey store.
export type IPalWalletAddressWithPasskeysDto = IPalWalletAddressDto & {
  passkeys: IPalWalletAddressPasskeyDto[];
};

// fetch and getByAlias return wallets without keys or passkeys.
// Use fetchWithKeys or fetchWithPasskeys for anything that reads or changes them.
export interface IPalWalletAddressRepository {
  store(walletAddress: IPalWalletAddressDto): Promise<void>;
  fetch(ids: string[]): Promise<IPalWalletAddressDto[]>;
  fetchWithKeys(id: string): Promise<IPalWalletAddressWithKeysDto | null>;
  fetchWithPasskeys(
    id: string
  ): Promise<IPalWalletAddressWithPasskeysDto | null>;

  getByAlias(
    domain: string | null,
    pathName: string
  ): Promise<IPalWalletAddressDto | null>;

  storeKey(key: IPalWalletAddressKeyDto): Promise<void>;

  insertPasskey(passkey: IPalWalletAddressPasskeyDto): Promise<void>;

  revokePasskey(passkey: IPalWalletAddressPasskeyDto): Promise<void>;
}
