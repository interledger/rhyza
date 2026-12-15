import {
  IPalWalletAddressPasskeyCreateDto,
  IPalWalletAddressPasskeyDto
} from '../types/wallet-addresses';
import {
  PbAddWalletAddressPasskeyRequest,
  PbWalletAddressPasskey
} from '../proto_generated';

export function addWalletAddressPasskeyRequestToPb(
  walletAddressId: string,
  passkey: IPalWalletAddressPasskeyCreateDto
): PbAddWalletAddressPasskeyRequest {
  return new PbAddWalletAddressPasskeyRequest()
    .setWalletAddressId(walletAddressId)
    .setCredentialId(passkey.credentialId)
    .setPublicKey(passkey.publicKey)
    .setRpId(passkey.rpId)
    .setTransportsList(passkey.transports ?? []);
}

export function walletAddressPasskeyCreateFromPb(
  pb: PbAddWalletAddressPasskeyRequest
): IPalWalletAddressPasskeyCreateDto {
  const transports = pb.getTransportsList();
  return {
    credentialId: pb.getCredentialId(),
    publicKey: pb.getPublicKey(),
    rpId: pb.getRpId(),
    ...(transports.length ? { transports } : {})
  };
}

export function walletAddressPasskeyToPb(
  passkey: IPalWalletAddressPasskeyDto
): PbWalletAddressPasskey {
  const pb = new PbWalletAddressPasskey()
    .setWalletAddressId(passkey.walletAddressId)
    .setCredentialId(passkey.credentialId)
    .setPublicKey(passkey.publicKey)
    .setRpId(passkey.rpId)
    .setTransportsList(passkey.transports ?? [])
    .setRevoked(passkey.revoked);

  if (passkey.revokedAt) {
    pb.setRevokedAt(passkey.revokedAt.getTime());
  }

  return pb;
}

export function walletAddressPasskeyFromPb(
  pb: PbWalletAddressPasskey
): IPalWalletAddressPasskeyDto {
  const transports = pb.getTransportsList();
  const passkey: IPalWalletAddressPasskeyDto = {
    walletAddressId: pb.getWalletAddressId(),
    credentialId: pb.getCredentialId(),
    publicKey: pb.getPublicKey(),
    rpId: pb.getRpId(),
    ...(transports.length ? { transports } : {}),
    revoked: pb.getRevoked()
  };

  const revokedAt = pb.getRevokedAt();
  if (pb.hasRevokedAt() && revokedAt !== undefined) {
    passkey.revokedAt = new Date(revokedAt);
  }

  return passkey;
}
