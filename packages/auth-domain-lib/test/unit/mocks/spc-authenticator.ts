import * as crypto from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import {
  ISpcAssertion,
  ISpcInteraction,
  ISpcPasskey
} from '../../../src/grant/interfaces';

export type SpcAlgorithm = 'ES256' | 'RS256' | 'ML-DSA-44';

const UP_AND_UV = 0x05;

function createKey(alg: SpcAlgorithm): {
  privateKey: crypto.KeyObject;
  cose: Map<number, number | Uint8Array>;
} {
  const field = (value: string | undefined) =>
    new Uint8Array(Buffer.from(value!, 'base64url'));

  if (alg === 'ES256') {
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const { x, y } = pair.publicKey.export({ format: 'jwk' });
    return {
      privateKey: pair.privateKey,
      cose: new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, field(x)],
        [-3, field(y)]
      ])
    };
  }
  if (alg === 'RS256') {
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const { n, e } = pair.publicKey.export({ format: 'jwk' });
    return {
      privateKey: pair.privateKey,
      cose: new Map<number, number | Uint8Array>([
        [1, 3],
        [3, -257],
        [-1, field(n)],
        [-2, field(e)]
      ])
    };
  }
  const pair = crypto.generateKeyPairSync('ml-dsa-44');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
  return {
    privateKey: pair.privateKey,
    cose: new Map<number, number | Uint8Array>([
      [1, 7],
      [3, -48],
      // The raw public key is the last 1312 bytes of the SPKI.
      [-1, new Uint8Array(spki.subarray(-1312))]
    ])
  };
}

export interface SignOptions {
  origin?: string;
  topOrigin?: string;
  clientData?: object;
  payment?: object;
  flags?: number;
  signedRpId?: string;
}

/** A passkey that signs SPC assertions like a browser does. */
export class SpcAuthenticator {
  readonly passkey: ISpcPasskey;
  private readonly _privateKey: crypto.KeyObject;
  private readonly _hash: 'sha256' | null;

  constructor(credentialId: string, rpId: string, alg: SpcAlgorithm = 'ES256') {
    const { privateKey, cose } = createKey(alg);
    this._privateKey = privateKey;
    this._hash = alg === 'ML-DSA-44' ? null : 'sha256';
    this.passkey = {
      credentialId,
      rpId,
      publicKey: Buffer.from(isoCBOR.encode(cose)).toString('base64url')
    };
  }

  sign(
    spc: Omit<ISpcInteraction, 'expiresAt'>,
    options: SignOptions = {}
  ): ISpcAssertion {
    const origin = options.origin ?? spc.payeeOrigin;
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'payment.get',
        challenge: spc.challenge,
        origin,
        crossOrigin: false,
        payment: {
          rpId: spc.rpId,
          topOrigin: options.topOrigin ?? origin,
          payeeName: spc.payeeName,
          payeeOrigin: spc.payeeOrigin,
          total: spc.total,
          instrument: spc.instrument,
          ...options.payment
        },
        ...options.clientData
      })
    );
    const sha256 = (data: string | Buffer) =>
      crypto.createHash('sha256').update(data).digest();
    const authenticatorData = Buffer.concat([
      sha256(options.signedRpId ?? spc.rpId),
      Buffer.from([options.flags ?? UP_AND_UV]),
      Buffer.from([0, 0, 0, 1]) // signature counter
    ]);
    const signature = crypto.sign(
      this._hash,
      Buffer.concat([authenticatorData, sha256(clientDataJSON)]),
      this._privateKey
    );

    return {
      id: this.passkey.credentialId,
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        authenticatorData: authenticatorData.toString('base64url'),
        signature: signature.toString('base64url')
      }
    };
  }
}
