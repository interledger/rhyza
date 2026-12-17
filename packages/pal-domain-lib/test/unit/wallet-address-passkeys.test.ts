import { beforeEach, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { NullLogger } from 'common-types-lib';
import { IPalWalletAddressPasskeyCreateDto } from 'pal-public-types-lib';
import {
  DuplicateWalletAddressPasskeyError,
  InvalidWalletAddressPasskeyError,
  WalletAddressAggregate,
  WalletAddressNotFoundError,
  WalletAddressPasskeyAlreadyRevokedError,
  WalletAddressPasskeyNotFoundError
} from '../../src';
import { MockWalletRepo } from './mocks';

const logger = new NullLogger();
const walletId = 'wallet-1';

const VALID_PASSKEY: IPalWalletAddressPasskeyCreateDto = {
  credentialId: 'Y3JlZGVudGlhbC0x',
  publicKey: 'pQECAyYgASFYIBX0Gc4l-Lw8dGS8QfqF1Y0kSvEt9Q8q7t7xQyQZPZbq',
  rpId: 'wallet.example',
  transports: ['internal']
};

let walletRepo: MockWalletRepo;
let walletAggregate: WalletAddressAggregate;

beforeEach(async () => {
  walletRepo = new MockWalletRepo();
  walletAggregate = new WalletAddressAggregate(walletRepo, logger);

  await walletRepo.store({
    id: walletId,
    publicName: 'Sarah',
    assetCode: 'USD',
    assetScale: 2,
    isActive: true,
    aliases: [{ domain: 'example.com', pathName: 'sarah', walletId }]
  });
});

async function storedPasskeys() {
  return (await walletRepo.fetchWithPasskeys(walletId))?.passkeys ?? [];
}

test('PAL WalletAddress Passkeys - add passkey for existing wallet', async () => {
  await walletAggregate.addWalletAddressPasskey(walletId, VALID_PASSKEY);

  assert.deepEqual(await storedPasskeys(), [
    { walletAddressId: walletId, ...VALID_PASSKEY, revoked: false }
  ]);
});

test('PAL WalletAddress Passkeys - add passkey for missing wallet fails', async () => {
  await assert.rejects(
    () => walletAggregate.addWalletAddressPasskey('missing', VALID_PASSKEY),
    WalletAddressNotFoundError
  );
});

test('PAL WalletAddress Passkeys - reject invalid passkey', async () => {
  await assert.rejects(
    () =>
      walletAggregate.addWalletAddressPasskey(walletId, {
        ...VALID_PASSKEY,
        publicKey: 'not base64url'
      }),
    InvalidWalletAddressPasskeyError
  );
});

test('PAL WalletAddress Passkeys - reject duplicate credentialId', async () => {
  await walletAggregate.addWalletAddressPasskey(walletId, VALID_PASSKEY);

  await assert.rejects(
    () => walletAggregate.addWalletAddressPasskey(walletId, VALID_PASSKEY),
    DuplicateWalletAddressPasskeyError
  );
});

test('PAL WalletAddress Passkeys - same credentialId can be added to another wallet', async () => {
  await walletRepo.store({
    id: 'wallet-2',
    publicName: 'Sarah 2',
    assetCode: 'EUR',
    assetScale: 2,
    isActive: true,
    aliases: []
  });

  await walletAggregate.addWalletAddressPasskey(walletId, VALID_PASSKEY);
  await walletAggregate.addWalletAddressPasskey('wallet-2', VALID_PASSKEY);

  assert.deepEqual((await walletRepo.fetchWithPasskeys('wallet-2'))?.passkeys, [
    { walletAddressId: 'wallet-2', ...VALID_PASSKEY, revoked: false }
  ]);
  assert.equal((await storedPasskeys()).length, 1);
});

test('PAL WalletAddress Passkeys - list passkeys includes revoked ones', async () => {
  const other = { ...VALID_PASSKEY, credentialId: 'b3RoZXI' };
  await walletAggregate.addWalletAddressPasskey(walletId, VALID_PASSKEY);
  await walletAggregate.addWalletAddressPasskey(walletId, other);
  await walletAggregate.revokeWalletAddressPasskey(
    walletId,
    other.credentialId
  );

  const passkeys = await walletAggregate.getWalletAddressPasskeys(walletId);

  assert.deepEqual(
    passkeys.map(({ credentialId, revoked }) => ({ credentialId, revoked })),
    [
      { credentialId: VALID_PASSKEY.credentialId, revoked: false },
      { credentialId: other.credentialId, revoked: true }
    ]
  );
});

test('PAL WalletAddress Passkeys - list passkeys for missing wallet fails', async () => {
  await assert.rejects(
    () => walletAggregate.getWalletAddressPasskeys('missing'),
    WalletAddressNotFoundError
  );
});

test('PAL WalletAddress Passkeys - revoke marks passkey as revoked', async () => {
  await walletAggregate.addWalletAddressPasskey(walletId, VALID_PASSKEY);

  await walletAggregate.revokeWalletAddressPasskey(
    walletId,
    VALID_PASSKEY.credentialId
  );

  const [passkey] = await storedPasskeys();
  assert.equal(passkey.revoked, true);
  assert.ok(passkey.revokedAt instanceof Date);
});

test('PAL WalletAddress Passkeys - second revoke fails and keeps revokedAt', async () => {
  await walletAggregate.addWalletAddressPasskey(walletId, VALID_PASSKEY);
  await walletAggregate.revokeWalletAddressPasskey(
    walletId,
    VALID_PASSKEY.credentialId
  );
  const [first] = await storedPasskeys();

  await assert.rejects(
    () =>
      walletAggregate.revokeWalletAddressPasskey(
        walletId,
        VALID_PASSKEY.credentialId
      ),
    WalletAddressPasskeyAlreadyRevokedError
  );

  const [second] = await storedPasskeys();
  assert.equal(second.revokedAt, first.revokedAt);
});

test('PAL WalletAddress Passkeys - concurrent revokes keep the first revokedAt', async () => {
  await walletAggregate.addWalletAddressPasskey(walletId, VALID_PASSKEY);

  // Both calls read the passkey as not revoked before either writes.
  const results = await Promise.allSettled([
    walletAggregate.revokeWalletAddressPasskey(
      walletId,
      VALID_PASSKEY.credentialId
    ),
    walletAggregate.revokeWalletAddressPasskey(
      walletId,
      VALID_PASSKEY.credentialId
    )
  ]);

  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.ok(
    (results[1] as PromiseRejectedResult).reason instanceof
      WalletAddressPasskeyAlreadyRevokedError
  );
  const [passkey] = await storedPasskeys();
  assert.equal(passkey.revoked, true);
  assert.ok(passkey.revokedAt instanceof Date);
});

test('PAL WalletAddress Passkeys - revoked credentialId cannot be registered again', async () => {
  await walletAggregate.addWalletAddressPasskey(walletId, VALID_PASSKEY);
  await walletAggregate.revokeWalletAddressPasskey(
    walletId,
    VALID_PASSKEY.credentialId
  );

  await assert.rejects(
    () => walletAggregate.addWalletAddressPasskey(walletId, VALID_PASSKEY),
    DuplicateWalletAddressPasskeyError
  );
});

test('PAL WalletAddress Passkeys - revoke unknown credentialId fails', async () => {
  await assert.rejects(
    () => walletAggregate.revokeWalletAddressPasskey(walletId, 'unknown'),
    WalletAddressPasskeyNotFoundError
  );
});

test('PAL WalletAddress Passkeys - revoke on missing wallet fails', async () => {
  await assert.rejects(
    () =>
      walletAggregate.revokeWalletAddressPasskey(
        'missing',
        VALID_PASSKEY.credentialId
      ),
    WalletAddressPasskeyNotFoundError
  );
});
