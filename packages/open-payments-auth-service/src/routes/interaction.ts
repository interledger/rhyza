import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import {
  AuthClient,
  AuthClientGrantNotFoundError,
  AuthClientInvalidGrantError,
  AuthClientInvalidInteractionError,
  AuthClientUnknownInteractionError,
  FinishInteractionResult,
  StartInteractionResult
} from 'auth-client-lib';
import { OpenPaymentsAuthServerRouteError } from '../errors';
import { calculateInteractionHash } from '../utils';

interface InteractionRouteOptions extends FastifyPluginOptions {
  authClient: AuthClient;
  openPaymentsAuthServerUrl: string;
  idpUrl: string;
}

function finishRedirect(
  finishUri: string,
  params: Record<string, string>
): string {
  const redirectUrl = new URL(finishUri);
  for (const [key, value] of Object.entries(params)) {
    redirectUrl.searchParams.set(key, value);
  }
  return redirectUrl.toString();
}

export async function interactionRoutes(
  server: FastifyInstance,
  opts: InteractionRouteOptions
): Promise<void> {
  server.get<{
    Params: { grantId: string };
    session: { authenticated: boolean };
  }>('/interaction/:grantId/start', async (request, reply) => {
    const { authClient } = opts;
    const { grantId } = request.params;
    let interaction: StartInteractionResult;
    try {
      interaction = await authClient.startInteraction(grantId);
    } catch (err) {
      if (err instanceof AuthClientGrantNotFoundError) {
        throw new OpenPaymentsAuthServerRouteError(
          400,
          'unknown interaction',
          'unknown_interaction'
        );
      }
      if (
        err instanceof AuthClientInvalidInteractionError ||
        err instanceof AuthClientInvalidGrantError
      ) {
        throw new OpenPaymentsAuthServerRouteError(
          403,
          'invalid interaction',
          'invalid_interaction'
        );
      }
      throw err;
    }
    const { id, nonce, clientUri, clientName } = interaction;

    request.session.interactionSessionId = nonce;

    const redirectUrl = new URL(opts.idpUrl);
    redirectUrl.searchParams.set('interactId', id);
    redirectUrl.searchParams.set('nonce', nonce);
    redirectUrl.searchParams.set('clientName', clientName);
    redirectUrl.searchParams.set('clientUri', clientUri);
    return reply.redirect(redirectUrl.toString());
  });

  server.post<{
    Params: { grantId: string };
  }>('/interaction/:grantId/finish', async (request, reply) => {
    const { authClient } = opts;
    const { grantId } = request.params;

    // no stored session (never started, or expired from the store)
    if (!request.session.interactionSessionId) {
      return reply.status(401).send();
    }

    const grant = await authClient.getGrant(grantId);
    if (!grant) return reply.status(404).send();

    if (request.session.interactionSessionId !== grant.interactionNonce) {
      return reply.status(401).send();
    }

    const finishUri = grant.finishUri || undefined;
    let result: FinishInteractionResult;
    try {
      result = await authClient.finishInteraction(
        grantId,
        grant.interactionNonce
      );
    } catch (err) {
      if (
        err instanceof AuthClientGrantNotFoundError ||
        err instanceof AuthClientUnknownInteractionError
      ) {
        if (finishUri) {
          return reply.redirect(
            finishRedirect(finishUri, {
              result: 'unknown_interaction',
              message: err.message || 'unknown interaction'
            })
          );
        }
        throw new OpenPaymentsAuthServerRouteError(
          404,
          err.message || 'unknown interaction',
          'unknown_interaction'
        );
      }

      if (err instanceof AuthClientInvalidInteractionError) {
        if (finishUri) {
          return reply.redirect(
            finishRedirect(finishUri, {
              result: 'invalid_interaction',
              message: err.message || 'invalid interaction'
            })
          );
        }
        throw new OpenPaymentsAuthServerRouteError(
          401,
          err.message || 'invalid interaction',
          'invalid_interaction'
        );
      }

      if (err instanceof AuthClientInvalidGrantError) {
        if (finishUri) {
          return reply.redirect(
            finishRedirect(finishUri, {
              result: 'grant_invalid',
              message: err.message || 'grant is invalid'
            })
          );
        }
        throw new OpenPaymentsAuthServerRouteError(
          401,
          err.message || 'interaction is not active',
          'invalid_interaction'
        );
      }
      throw err;
    }

    if (result.finishUri) {
      if (grant.interaction?.state === 'REJECTED') {
        return reply.redirect(
          finishRedirect(result.finishUri, { result: 'grant_rejected' })
        );
      }

      const interactionHash = calculateInteractionHash(
        result.clientNonce,
        result.interactNonce,
        result.interactRef,
        opts.openPaymentsAuthServerUrl
      );

      return reply.redirect(
        finishRedirect(result.finishUri, {
          hash: interactionHash,
          interact_ref: result.interactRef
        })
      );
    } else {
      return reply.status(202).send();
    }
  });
}
