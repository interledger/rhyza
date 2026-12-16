import { isDeepStrictEqual } from 'util';
import { verifyAuthenticationResponse } from '@simplewebauthn/server';
import { InvalidInteractionError } from './errors';
import { ISpcAssertion, ISpcInteraction, ISpcPasskey } from './interfaces';

// The parts of the signed client data that are checked here. The rest is
// checked by verifyAuthenticationResponse.
interface SpcClientData {
  origin: string;
  topOrigin?: string;
  payment: {
    rpId: string;
    topOrigin: string;
    payeeName?: string;
    payeeOrigin?: string;
    paymentEntitiesLogos?: unknown[];
    total: { currency: string; value: string };
    instrument: { displayName: string; icon: string; details?: string };
  };
}

function parseClientData(clientDataJSON: string): SpcClientData {
  try {
    const data = JSON.parse(
      Buffer.from(clientDataJSON, 'base64url').toString('utf8')
    );
    const { total, instrument } = data?.payment ?? {};
    if (total && typeof instrument?.icon === 'string') return data;
  } catch {
    // Not JSON, handled below.
  }
  throw new InvalidInteractionError('SPC client data has no payment details');
}

// The browser signs a normalized icon URL.
function normalizeUrl(url: string): string {
  return URL.canParse(url) ? new URL(url).href : url;
}

/** Checks that the browser showed exactly the payment details we issued. */
function assertPaymentMatches(
  { payment }: SpcClientData,
  spc: ISpcInteraction
): void {
  const { total, instrument } = payment;
  const shown = {
    rpId: payment.rpId,
    payeeName: payment.payeeName,
    payeeOrigin: payment.payeeOrigin,
    total: { currency: total.currency, value: total.value },
    instrument: {
      displayName: instrument.displayName,
      icon: normalizeUrl(instrument.icon)
    }
  };
  const issued = {
    rpId: spc.rpId,
    payeeName: spc.payeeName,
    payeeOrigin: spc.payeeOrigin,
    total: spc.total,
    instrument: { ...spc.instrument, icon: normalizeUrl(spc.instrument.icon) }
  };
  // Details that we never issue, but that the browser would have shown.
  const hasOtherDetails =
    payment.paymentEntitiesLogos?.length || instrument.details;

  if (hasOtherDetails || !isDeepStrictEqual(shown, issued)) {
    throw new InvalidInteractionError(
      'SPC payment details do not match the grant'
    );
  }
}

/**
 * Verifies a Secure Payment Confirmation assertion, following
 * https://www.w3.org/TR/secure-payment-confirmation/#sctn-verifying-assertion.
 * The signature counter is not checked, since passkeys are stored without one.
 *
 * The browser signs the origins that SPC actually ran on, so checking them
 * against the origins the client declared in `interact.spc` ensures that the
 * payee origin the browser showed is the site the user was on.
 */
export async function verifySpcAssertion(
  assertion: ISpcAssertion,
  spc: ISpcInteraction,
  passkeys: ISpcPasskey[]
): Promise<void> {
  const passkey = passkeys.find(
    ({ credentialId }) =>
      credentialId === assertion.id && spc.credentialIds.includes(credentialId)
  );
  if (!passkey) {
    throw new InvalidInteractionError('SPC passkey was not offered');
  }

  const clientData = parseClientData(assertion.response.clientDataJSON);
  assertPaymentMatches(clientData, spc);

  if (clientData.payment.topOrigin !== spc.payeeOrigin) {
    throw new InvalidInteractionError('SPC was used on an unexpected origin');
  }
  const expectedOrigin = spc.frameOrigin
    ? [spc.payeeOrigin, spc.frameOrigin]
    : spc.payeeOrigin;

  let verified: boolean;
  try {
    ({ verified } = await verifyAuthenticationResponse({
      response: {
        id: assertion.id,
        rawId: assertion.id,
        type: 'public-key',
        response: assertion.response,
        clientExtensionResults: {}
      },
      expectedType: 'payment.get',
      expectedChallenge: spc.challenge,
      expectedOrigin,
      expectedTopOrigin: spc.payeeOrigin,
      expectedRPID: spc.rpId,
      requireUserVerification: true,
      credential: {
        id: passkey.credentialId,
        publicKey: new Uint8Array(Buffer.from(passkey.publicKey, 'base64url')),
        counter: 0
      }
    }));
  } catch (err) {
    throw new InvalidInteractionError(
      `SPC assertion is invalid: ${(err as Error).message}`
    );
  }
  if (!verified) {
    throw new InvalidInteractionError('SPC signature is invalid');
  }
}
