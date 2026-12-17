const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/*
 * True when value is non-empty, unpadded base64url that decodes to at least
 * one byte and re-encodes to the same string. That rules out a lone trailing
 * character (it encodes no byte) and trailing characters with non-zero
 * unused bits (e.g. 'YR', which decodes to the same byte as 'YQ'), so each
 * byte sequence has exactly one accepted spelling.
 */
export function isCanonicalBase64Url(value: unknown): value is string {
  if (typeof value !== 'string' || !BASE64URL_PATTERN.test(value)) {
    return false;
  }

  const remainder = value.length % 4;
  if (remainder === 1) {
    return false;
  }
  if (remainder === 0) {
    return true;
  }

  // Two trailing characters carry 8 bits (4 unused); three carry 16 (2 unused).
  const unusedBitsMask = remainder === 2 ? 0b1111 : 0b11;
  const lastValue = BASE64URL_ALPHABET.indexOf(value[value.length - 1]);
  return (lastValue & unusedBitsMask) === 0;
}
