import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { IPalWalletAddressPasskeyCreateDto } from 'pal-public-types-lib';
import {
  DuplicateWalletAddressPasskeyError,
  InvalidWalletAddressPasskeyError,
  PalWalletAddress,
  PalWalletAddressPasskey,
  WalletAddressPasskeyAlreadyRevokedError,
  WalletAddressPasskeyNotFoundError
} from '../../src';

const VALID_PASSKEY: IPalWalletAddressPasskeyCreateDto = {
  credentialId: 'Y3JlZGVudGlhbC0x',
  publicKey: 'pQECAyYgASFYIBX0Gc4l-Lw8dGS8QfqF1Y0kSvEt9Q8q7t7xQyQZPZbq',
  rpId: 'wallet.example',
  transports: ['internal', 'hybrid']
};

test('PalWalletAddressPasskey.create stores a valid passkey', () => {
  const obj = PalWalletAddressPasskey.create(
    'wallet-1',
    VALID_PASSKEY
  ).toObject();

  assert.deepEqual(obj, {
    walletAddressId: 'wallet-1',
    ...VALID_PASSKEY,
    revoked: false
  });
});

test('PalWalletAddressPasskey.create leaves out transports when not given', () => {
  const obj = PalWalletAddressPasskey.create('wallet-1', {
    ...VALID_PASSKEY,
    transports: undefined
  }).toObject();

  assert.equal('transports' in obj, false);
});

test('PalWalletAddressPasskey.create rejects invalid input', () => {
  const invalid: Partial<IPalWalletAddressPasskeyCreateDto>[] = [
    { credentialId: '' },
    { credentialId: 'not+base64url/' },
    { credentialId: 'a'.repeat(1365) },
    { publicKey: '' },
    { publicKey: 'has=padding' },
    { publicKey: 'a' },
    { publicKey: 'YWF' },
    { credentialId: 'YR' },
    { rpId: '' },
    { transports: 'internal' as unknown as string[] },
    { transports: [''] }
  ];

  for (const override of invalid) {
    assert.throws(
      () =>
        PalWalletAddressPasskey.create('wallet-1', {
          ...VALID_PASSKEY,
          ...override
        }),
      InvalidWalletAddressPasskeyError,
      JSON.stringify(override)
    );
  }
});

test('PalWalletAddressPasskey.revoke rejects a second revoke and keeps revokedAt', () => {
  const passkey = PalWalletAddressPasskey.create('wallet-1', VALID_PASSKEY);

  const revokedAt = passkey.revoke();
  assert.ok(revokedAt instanceof Date);
  assert.equal(passkey.revokedAt, revokedAt);

  assert.throws(
    () => passkey.revoke(),
    WalletAddressPasskeyAlreadyRevokedError
  );
  assert.equal(passkey.revoked, true);
  assert.equal(passkey.revokedAt, revokedAt);
});

test('PalWalletAddressPasskey round-trips through toObject and fromObject', () => {
  const passkey = PalWalletAddressPasskey.create('wallet-1', VALID_PASSKEY);
  passkey.revoke();

  const restored = PalWalletAddressPasskey.fromObject(passkey.toObject());

  assert.deepEqual(restored.toObject(), passkey.toObject());
});

test('PalWalletAddress.addPasskey rejects a duplicate credentialId', () => {
  const wallet = new PalWalletAddress('wallet-1', 'Sarah', 'USD', 2);
  wallet.addPasskey(VALID_PASSKEY);

  assert.throws(
    () => wallet.addPasskey({ ...VALID_PASSKEY, publicKey: 'b3RoZXI' }),
    DuplicateWalletAddressPasskeyError
  );
});

test('PalWalletAddress.addPasskey rejects a revoked credentialId', () => {
  const wallet = new PalWalletAddress('wallet-1', 'Sarah', 'USD', 2);
  wallet.addPasskey(VALID_PASSKEY).revoke();

  assert.throws(
    () => wallet.addPasskey(VALID_PASSKEY),
    DuplicateWalletAddressPasskeyError
  );
});

test('PalWalletAddress.getPasskey throws for an unknown credentialId', () => {
  const wallet = new PalWalletAddress('wallet-1', 'Sarah', 'USD', 2);

  assert.throws(
    () => wallet.getPasskey('unknown'),
    WalletAddressPasskeyNotFoundError
  );
});
