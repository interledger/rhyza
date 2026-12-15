'use strict';

import { createPrivateKey, KeyObject } from 'node:crypto';
import { createAuthenticatedClient } from '@interledger/open-payments';
import {
  GrantedIncomingPaymentReader,
  IGrantedIncomingPaymentReader
} from './granted-incoming-payment-reader';

const PRIVATE_KEY = 'OPEN_PAYMENTS_CLIENT_PRIVATE_KEY';
const KEY_ID = 'OPEN_PAYMENTS_CLIENT_KEY_ID';
const WALLET_ADDRESS_URL = 'OPEN_PAYMENTS_CLIENT_WALLET_ADDRESS_URL';

/** Who this Rhyza is to other Open Payments servers. */
export interface OpenPaymentsClientConfig {
  privateKey: KeyObject;
  keyId: string;
  /** A wallet address whose `jwks.json` publishes the key. */
  walletAddressUrl: string;
}

/**
 * Reads the client's identity from the environment. Returns `undefined` when
 * none of it is set, and throws when only part of it is.
 */
export function openPaymentsClientConfig(
  env: NodeJS.ProcessEnv = process.env
): OpenPaymentsClientConfig | undefined {
  const names = [PRIVATE_KEY, KEY_ID, WALLET_ADDRESS_URL];
  if (names.every((name) => !env[name])) return undefined;

  return {
    privateKey: parsePrivateKey(required(env, PRIVATE_KEY)),
    keyId: required(env, KEY_ID),
    walletAddressUrl: parseWalletAddressUrl(required(env, WALLET_ADDRESS_URL))
  };
}

export async function createGrantedReader(
  config: OpenPaymentsClientConfig
): Promise<IGrantedIncomingPaymentReader> {
  // Never give this client a logger: at debug level it logs whole bodies,
  // which hold access tokens and STREAM shared secrets.
  return new GrantedIncomingPaymentReader(
    await createAuthenticatedClient({
      privateKey: config.privateKey,
      keyId: config.keyId,
      walletAddressUrl: config.walletAddressUrl
    })
  );
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) {
    throw new Error(
      `${name} is not set; set all of the Open Payments client's variables or none`
    );
  }
  return value;
}

function parsePrivateKey(pem: string): KeyObject {
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey(pem);
  } catch {
    // Reported below, without the value.
  }
  if (key?.asymmetricKeyType !== 'ed25519') {
    throw new Error(`${PRIVATE_KEY} must be an Ed25519 private key in PEM`);
  }
  return key;
}

function parseWalletAddressUrl(url: string): string {
  const protocol = URL.canParse(url) ? new URL(url).protocol : undefined;
  if (protocol !== 'https:' && protocol !== 'http:') {
    throw new Error(`${WALLET_ADDRESS_URL} must be an http or https URL`);
  }
  return url;
}
