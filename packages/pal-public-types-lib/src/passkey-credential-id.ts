import { isCanonicalBase64Url } from './base64url';

/*
 * WebAuthn limits credential IDs to 1023 bytes, which is 1364 base64url
 * characters without padding.
 */
export const PASSKEY_CREDENTIAL_ID_MAX_LENGTH = 1364;

export function isValidPasskeyCredentialId(
  credentialId: unknown
): credentialId is string {
  return (
    isCanonicalBase64Url(credentialId) &&
    credentialId.length <= PASSKEY_CREDENTIAL_ID_MAX_LENGTH
  );
}
