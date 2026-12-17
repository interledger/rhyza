import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ISpcAssertion, ISpcInteraction } from '../../src/grant/interfaces';
import { verifySpcAssertion } from '../../src/grant/spc-assertion';
import { SignOptions, SpcAlgorithm, SpcAuthenticator } from './mocks';

const ORIGIN = 'https://shop.example';
const RP_ID = 'wallet.example';

const SPC: ISpcInteraction = {
  challenge: Buffer.alloc(32, 1).toString('base64url'),
  expiresAt: new Date(Date.now() + 60_000),
  rpId: RP_ID,
  credentialIds: ['cred1', 'cred2'],
  instrument: {
    displayName: 'Alice',
    icon: 'https://wallet.example/icon.png'
  },
  payeeName: 'Shop',
  payeeOrigin: ORIGIN,
  total: { currency: 'USD', value: '5.00' }
};

const alice = new SpcAuthenticator('cred1', RP_ID);

function assertRejected(
  assertion: ISpcAssertion,
  message: RegExp,
  passkeys = [alice.passkey],
  spc = SPC
) {
  return assert.rejects(verifySpcAssertion(assertion, spc, passkeys), {
    name: 'InvalidInteractionError',
    message
  });
}

describe('verifySpcAssertion', () => {
  for (const alg of ['ES256', 'RS256', 'ML-DSA-44'] as SpcAlgorithm[]) {
    it(`accepts a valid ${alg} assertion`, async () => {
      const authenticator = new SpcAuthenticator('cred2', RP_ID, alg);

      await verifySpcAssertion(authenticator.sign(SPC), SPC, [
        alice.passkey,
        authenticator.passkey
      ]);
    });

    it(`rejects an ${alg} assertion signed with another key`, async () => {
      const authenticator = new SpcAuthenticator('cred1', RP_ID, alg);
      const other = new SpcAuthenticator('cred1', RP_ID, alg);

      await assertRejected(other.sign(SPC), /signature/i, [
        authenticator.passkey
      ]);
    });
  }

  it('accepts an icon URL that the browser normalized', async () => {
    const spc = {
      ...SPC,
      instrument: { displayName: 'Alice', icon: 'https://wallet.example' }
    };
    const icon = 'https://wallet.example/';

    await verifySpcAssertion(
      alice.sign(spc, {
        payment: { instrument: { displayName: 'Alice', icon } }
      }),
      spc,
      [alice.passkey]
    );
  });

  describe('without a payee name', () => {
    // Issued when the AS can't tell which wallet address the receiver belongs to.
    const { payeeName, ...spc } = SPC;

    it('accepts an assertion that shows no payee name', async () => {
      await verifySpcAssertion(alice.sign(spc), spc, [alice.passkey]);
    });

    it('rejects an assertion that shows a payee name', () =>
      assertRejected(
        alice.sign(spc, { payment: { payeeName } }),
        /payment details/,
        [alice.passkey],
        spc
      ));
  });

  describe('with a declared frame origin', () => {
    const FRAME = 'https://psp.example';
    const framed = { ...SPC, frameOrigin: FRAME };

    it('accepts SPC run in the declared iframe', async () => {
      await verifySpcAssertion(
        alice.sign(framed, {
          origin: FRAME,
          topOrigin: ORIGIN,
          // As browsers set it for WebAuthn in a cross-origin iframe.
          clientData: { crossOrigin: true, topOrigin: ORIGIN }
        }),
        framed,
        [alice.passkey]
      );
    });

    it('accepts SPC run in the top-level page', async () => {
      await verifySpcAssertion(alice.sign(framed), framed, [alice.passkey]);
    });

    it('rejects SPC run in another iframe', () =>
      assertRejected(
        alice.sign(framed, {
          origin: 'https://evil.example',
          topOrigin: ORIGIN
        }),
        /origin/,
        [alice.passkey],
        framed
      ));

    it('rejects SPC run on another top-level page', () =>
      assertRejected(
        alice.sign(framed, {
          origin: FRAME,
          topOrigin: 'https://evil.example'
        }),
        /origin/,
        [alice.passkey],
        framed
      ));
  });

  it('rejects SPC run in an iframe that was not declared', () =>
    assertRejected(
      alice.sign(SPC, { origin: 'https://psp.example', topOrigin: ORIGIN }),
      /origin/
    ));

  it('rejects a cross-origin WebAuthn top origin other than the declared one', () =>
    assertRejected(
      alice.sign(SPC, {
        clientData: { crossOrigin: true, topOrigin: 'https://evil.example' }
      }),
      /origin/
    ));

  const payment = /payment details/;
  const tampered: [string, SignOptions, RegExp][] = [
    [
      'amount',
      { payment: { total: { currency: 'USD', value: '1.00' } } },
      payment
    ],
    [
      'currency',
      { payment: { total: { currency: 'EUR', value: '5.00' } } },
      payment
    ],
    ['payee name', { payment: { payeeName: 'Other' } }, payment],
    ['missing payee name', { payment: { payeeName: undefined } }, payment],
    [
      'payee origin',
      { payment: { payeeOrigin: 'https://evil.example' } },
      payment
    ],
    ['missing payee origin', { payment: { payeeOrigin: undefined } }, payment],
    ['payment RP ID', { payment: { rpId: 'other.example' } }, payment],
    [
      'instrument name',
      { payment: { instrument: { ...SPC.instrument, displayName: 'Bob' } } },
      payment
    ],
    [
      'instrument details',
      { payment: { instrument: { ...SPC.instrument, details: 'Free' } } },
      payment
    ],
    [
      'icon type',
      {
        payment: {
          instrument: { ...SPC.instrument, icon: { toString: null } }
        }
      },
      payment
    ],
    ['payment', { clientData: { payment: undefined } }, payment],
    ['type', { clientData: { type: 'webauthn.get' } }, /type/],
    ['challenge', { clientData: { challenge: 'b3RoZXI' } }, /challenge/],
    ['origin', { origin: 'https://evil.example', topOrigin: ORIGIN }, /origin/],
    ['top origin', { topOrigin: 'https://evil.example' }, /origin/],
    ['signed RP ID', { signedRpId: 'other.example' }, /RP ID/],
    ['user presence', { flags: 0x04 }, /User not present/],
    ['user verification', { flags: 0x01 }, /User verification/]
  ];

  for (const [field, options, message] of tampered) {
    it(`rejects a wrong ${field}`, () =>
      assertRejected(alice.sign(SPC, options), message));
  }

  it('rejects client data that was changed after signing', async () => {
    const signed = alice.sign(SPC);
    const other = alice.sign(SPC, { payment: { extra: true } });

    await assertRejected(
      {
        ...signed,
        response: {
          ...signed.response,
          clientDataJSON: other.response.clientDataJSON
        }
      },
      /signature/
    );
  });

  it('rejects client data that is not JSON', () => {
    const signed = alice.sign(SPC);
    return assertRejected(
      { ...signed, response: { ...signed.response, clientDataJSON: 'AAAA' } },
      payment
    );
  });

  it('rejects a passkey that was not offered', () => {
    const other = new SpcAuthenticator('cred3', RP_ID);
    return assertRejected(other.sign(SPC), /not offered/, [other.passkey]);
  });

  it('rejects an offered passkey that was revoked since', () =>
    assertRejected(alice.sign(SPC), /not offered/, []));
});
