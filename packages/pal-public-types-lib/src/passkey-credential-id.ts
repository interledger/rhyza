/*
 * WebAuthn limits credential IDs to 1023 bytes, which is 1364 base64url
 * characters without padding.
 */
export const PASSKEY_CREDENTIAL_ID_MAX_LENGTH = 1364;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export function isValidPasskeyCredentialId(
  credentialId: unknown
): credentialId is string {
  return (
    typeof credentialId === 'string' &&
    credentialId.length <= PASSKEY_CREDENTIAL_ID_MAX_LENGTH &&
    BASE64URL_PATTERN.test(credentialId)
  );
}
