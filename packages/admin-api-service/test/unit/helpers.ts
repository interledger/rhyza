import Fastify from 'fastify';
import { ILogger } from 'common-types-lib';
import adminOpenApiJsonSchema from '../../../../docs/json/admin-api.json';
import { createErrorHandler } from '../../src/errors.js';
import { FastifyOpenApiValidator } from '../../src/validator.js';
import { ADMIN_API_MAX_PARAM_LENGTH } from '../../src/routes/wallet-addresses.js';

export function createTestApp() {
  const app = Fastify({ maxParamLength: ADMIN_API_MAX_PARAM_LENGTH });
  const validator = new FastifyOpenApiValidator(adminOpenApiJsonSchema);

  validator.addFormat('uint64', {
    validate: (data: string) => {
      try {
        return BigInt(data) >= BigInt(0);
      } catch {
        return false;
      }
    }
  });

  app.setValidatorCompiler(({ schema }) => validator.compile(schema));
  app.setErrorHandler(
    createErrorHandler({
      error: () => undefined
    } as unknown as ILogger)
  );

  return app;
}
