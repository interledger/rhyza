// RFC 15: an allocation scheme, then one or more segments, at most 1023
// characters. Addresses are case-sensitive.
const ILP_ADDRESS_PATTERN =
  /^(g|private|example|peer|self|test[1-3]?|local)([.][a-zA-Z0-9_~-]+)+$/;
const ILP_ADDRESS_MAX_LENGTH = 1023;

export function isValidIlpAddress(address: unknown): address is string {
  return (
    typeof address === 'string' &&
    address.length <= ILP_ADDRESS_MAX_LENGTH &&
    ILP_ADDRESS_PATTERN.test(address)
  );
}
