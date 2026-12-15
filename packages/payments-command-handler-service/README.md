# payments-command-handler-service

Handles the payments commands. It also reads remote incoming payments, when Rhyza quotes or pays one.

## The Open Payments client

A remote incoming payment is read without a token first. A server that doesn't show its `methods` that way, as Open Payments specifies, needs a grant and a signed request. For that, this Rhyza needs an identity:

| Variable                                  | Value                                                                   |
| ----------------------------------------- | ----------------------------------------------------------------------- |
| `OPEN_PAYMENTS_CLIENT_PRIVATE_KEY`        | The Ed25519 private key, as a PKCS#8 PEM. A secret.                     |
| `OPEN_PAYMENTS_CLIENT_KEY_ID`             | The key's `kid`                                                         |
| `OPEN_PAYMENTS_CLIENT_WALLET_ADDRESS_URL` | A wallet address this Rhyza serves, whose `jwks.json` publishes the key |

- **None set:** the service starts, and can only read incoming payments that show their `methods` without a grant, as another Rhyza's do.
- **Only some set, or an invalid value:** the service doesn't start.

Every replica gets the same values. With Docker Compose, set them in the service's `environment`: the compose files here don't pass them on from the shell.

### Set it up

1. Create the key, with OpenSSL. The `openssl` that comes with macOS is LibreSSL, and can't:

   ```bash
   openssl genpkey -algorithm ed25519 -out client-key.pem
   ```

2. Print its public JWK, with the `kid` you chose:

   ```bash
   node -e 'const { x } = require("crypto").createPublicKey(require("fs").readFileSync("client-key.pem")).export({ format: "jwk" }); console.log(JSON.stringify({ kid: "client-key-1", alg: "EdDSA", kty: "OKP", crv: "Ed25519", use: "sig", x }))'
   ```

3. Register that JWK for the wallet address through the admin API, with `POST /wallet-addresses/{id}/keys`, where `{id}` is the one `POST /wallet-addresses` returned. The key is then in `<wallet address>/jwks.json`. **Keep the `id` this answers with:** revoking the key needs it.
4. Set the three variables and start the service. The PEM keeps its line breaks, as in `"$(cat client-key.pem)"`. One with a literal `\n` is refused.

### Replace the key

Other servers may keep a copy of `jwks.json` for some minutes, so the old and new keys overlap:

1. Register the new key, next to the old one, with a `kid` never used for this wallet address.
2. Wait at least 5 minutes, then switch every replica to the new key and its `kid`.
3. Wait at least 5 minutes after the last replica stopped using the old key, then revoke it with `POST /wallet-addresses/{id}/keys/{keyId}/revoke`. `{keyId}` is the `id` returned when the key was registered, not its `kid`.
