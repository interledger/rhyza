'use strict';

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  AuthClientAlreadyExistsError,
  AuthClientDuplicateGrantError,
  AuthClientGrantNotFoundError
} from 'auth-client-lib';
import { httpStatusFromAuthClientError } from '../../src/errors.js';
import { createTestApp } from './helpers.js';

describe('httpStatusFromAuthClientError', () => {
  test('maps an auth client error to its mapped status', () => {
    assert.equal(
      httpStatusFromAuthClientError(
        new AuthClientGrantNotFoundError('message')
      ),
      404
    );
  });

  test('maps duplicate-grant and already-exists errors to 409', () => {
    assert.equal(
      httpStatusFromAuthClientError(new AuthClientDuplicateGrantError('x')),
      409
    );
    assert.equal(
      httpStatusFromAuthClientError(new AuthClientAlreadyExistsError('x')),
      409
    );
  });

  test('maps a non-auth-client error to 500', () => {
    assert.equal(httpStatusFromAuthClientError(new Error('other')), 500);
    assert.equal(httpStatusFromAuthClientError('other'), 500);
    assert.equal(httpStatusFromAuthClientError(undefined), 500);
  });
});

test('error handler returns the standard response for unhandled errors', async () => {
  const app = createTestApp();
  app.get('/error', async () => {
    throw new Error('sensitive internal details');
  });

  const response = await app.inject({ method: 'GET', url: '/error' });

  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.json(), { error: 'Unhandled error' });
});
