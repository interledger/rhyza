import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PASSKEY_CREDENTIAL_ID_MAX_LENGTH,
  isValidPasskeyCredentialId
} from '../../src/passkey-credential-id';

test('isValidPasskeyCredentialId accepts base64url strings', () => {
  for (const credentialId of ['Y3JlZGVudGlhbC0x', 'abc_-123', 'a']) {
    assert.equal(isValidPasskeyCredentialId(credentialId), true, credentialId);
  }
});

test('isValidPasskeyCredentialId allows at most 1364 characters', () => {
  assert.equal(PASSKEY_CREDENTIAL_ID_MAX_LENGTH, 1364);
  assert.equal(isValidPasskeyCredentialId('a'.repeat(1364)), true);
  assert.equal(isValidPasskeyCredentialId('a'.repeat(1365)), false);
});

test('isValidPasskeyCredentialId rejects other values', () => {
  for (const credentialId of [
    '',
    'not+base64url/',
    'has=padding',
    'has space',
    undefined,
    null,
    42
  ]) {
    assert.equal(
      isValidPasskeyCredentialId(credentialId),
      false,
      String(credentialId)
    );
  }
});
