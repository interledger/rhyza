import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { sendUnaryData, ServerUnaryCall } from '@grpc/grpc-js';
import { IMessage, IMessageConsumer, IMessageProducer } from 'common-types-lib';
import {
  IntrospectTokenRequest,
  IntrospectTokenResponse,
  SignatureData
} from 'auth-public-types-lib';
import { IGrantRepository, TokenIntrospectedEvent } from 'auth-domain-lib';
import { AuthServiceServer } from '../../src/grpc/grpc-service';

type UnaryHandler = {
  _handleUnary(
    call: Partial<ServerUnaryCall<unknown, unknown>>,
    callback: sendUnaryData<unknown>
  ): Promise<void>;
};

const keyClient = {
  kty: 'OKP',
  kid: 'key-1',
  alg: 'EdDSA',
  crv: 'Ed25519',
  x: 'abc'
};

const introspectRequest = (grantId: string) => {
  const signature = new SignatureData();
  signature.setUrl('https://auth.example/introspect');
  signature.setMethod('POST');
  signature.setHeaders('{}');
  signature.setKid('key-1');

  const request = new IntrospectTokenRequest();
  request.setId(grantId);
  request.setTokenValue('token-value');
  request.setSignatureData(signature);
  return request;
};

const introspect = async (
  client: TokenIntrospectedEvent['payload']['client']
) => {
  const grantId = randomUUID();
  const sent: IMessage[] = [];
  let onBatch: ((messages: IMessage[]) => Promise<void>) | undefined;
  const server = new AuthServiceServer(
    'test-instance',
    'localhost:0',
    {
      send: async (message: IMessage) => {
        sent.push(message);
        return [];
      }
    } as unknown as IMessageProducer,
    {
      setBatchCallbackFn: (fn: (messages: IMessage[]) => Promise<void>) => {
        onBatch = fn;
      }
    } as unknown as IMessageConsumer,
    {} as IGrantRepository,
    30_000
  );

  const response = await new Promise<IntrospectTokenResponse>(
    (resolve, reject) => {
      void (server as unknown as UnaryHandler)
        ._handleUnary(
          {
            request: introspectRequest(grantId),
            getDeadline: () => new Date(Date.now() + 10_000)
          },
          (error, value) => {
            if (error) {
              reject(error);
              return;
            }
            resolve(value as IntrospectTokenResponse);
          }
        )
        .then(async () => {
          const requestId = sent[0]?.requestId;
          const deliver = onBatch;
          if (!requestId || !deliver) {
            reject(new Error('introspect did not send a command'));
            return;
          }
          await deliver([
            new TokenIntrospectedEvent(
              {
                id: grantId,
                value: 'token-value',
                active: true,
                client
              },
              requestId
            )
          ]);
        })
        .catch(reject);
    }
  );
  return response;
};

describe('introspect token client mapping', () => {
  test('parses a serialized directed-identity key into a JWK', async () => {
    const response = await introspect(JSON.stringify(keyClient));
    const jwk = response.getJwk();

    assert.equal(response.hasWalletAddress(), false);
    assert.ok(jwk);
    assert.equal(jwk.getKty(), keyClient.kty);
    assert.equal(jwk.getKid(), keyClient.kid);
    assert.equal(jwk.getAlg(), keyClient.alg);
    assert.equal(jwk.getCrv(), keyClient.crv);
    assert.equal(jwk.getX(), keyClient.x);
  });

  test('keeps a wallet address as a string', async () => {
    const response = await introspect('https://client.example');

    assert.equal(response.getWalletAddress(), 'https://client.example');
    assert.equal(response.hasJwk(), false);
  });

  test('keeps a JSON string that is not a key as a wallet address', async () => {
    const response = await introspect('{"name":"not-a-key"}');

    assert.equal(response.getWalletAddress(), '{"name":"not-a-key"}');
    assert.equal(response.hasJwk(), false);
  });
});
