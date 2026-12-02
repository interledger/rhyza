'use strict';

import { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ILogger } from 'common-types-lib';
import {
  AuthClientAlreadyExistsError,
  AuthClientCardAuthorizationFinalizedError,
  AuthClientContinuationTooFastError,
  AuthClientDuplicateGrantError,
  AuthClientGrantNotFoundError,
  AuthClientInsufficientGrantError,
  AuthClientInvalidContinuationError,
  AuthClientInvalidGrantError,
  AuthClientInvalidGrantInputError,
  AuthClientInvalidInputError,
  AuthClientInvalidInteractionError,
  AuthClientInvalidRotationError,
  AuthClientNotCardAuthorizationGrantError,
  AuthClientNotFoundError,
  AuthClientPermissionDeniedError,
  AuthClientUnauthorizedRequestError,
  AuthClientUnknownAccessTokenError,
  AuthClientUnknownInteractionError,
  isAuthClientError
} from 'auth-client-lib';
import { components } from './types/generated/admin-api-types.js';

const HTTP_STATUS_BY_ERROR_NAME: Record<string, number> = {
  [AuthClientPermissionDeniedError.name]: 401,
  [AuthClientUnauthorizedRequestError.name]: 401,
  [AuthClientInvalidInputError.name]: 400,
  [AuthClientInvalidGrantInputError.name]: 400,
  [AuthClientNotCardAuthorizationGrantError.name]: 400,
  [AuthClientNotFoundError.name]: 404,
  [AuthClientGrantNotFoundError.name]: 404,
  [AuthClientUnknownAccessTokenError.name]: 404,
  [AuthClientUnknownInteractionError.name]: 404,
  [AuthClientInvalidGrantError.name]: 409,
  [AuthClientContinuationTooFastError.name]: 409,
  [AuthClientInvalidContinuationError.name]: 409,
  [AuthClientInvalidRotationError.name]: 409,
  [AuthClientInsufficientGrantError.name]: 409,
  [AuthClientInvalidInteractionError.name]: 409,
  [AuthClientAlreadyExistsError.name]: 409,
  [AuthClientDuplicateGrantError.name]: 409,
  [AuthClientCardAuthorizationFinalizedError.name]: 409
};

export function httpStatusFromAuthClientError(err: unknown): number {
  if (!isAuthClientError(err)) return 500;
  if (!Object.hasOwn(HTTP_STATUS_BY_ERROR_NAME, err.name)) return 500;
  return HTTP_STATUS_BY_ERROR_NAME[err.name];
}

export function createErrorHandler(logger: ILogger) {
  return function errorHandler(
    error: FastifyError,
    _: FastifyRequest,
    reply: FastifyReply
  ) {
    let adminApiError: components['schemas']['ErrorResponse'];
    let statusCode: number;

    if (error.validation) {
      statusCode = 400;
      adminApiError = { error: error.message };
    } else {
      logger.error(error, 'Unhandled error');

      statusCode = 500;
      adminApiError = { error: 'Unhandled error' };
    }

    reply.status(statusCode).send(adminApiError);
  };
}
