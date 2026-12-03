import Fastify from 'fastify';
import { ILogger } from 'common-types-lib';
import adminOpenApiJsonSchema from '../../../docs/json/admin-api.json';
import { createErrorHandler } from '../src/errors.js';
import { FastifyOpenApiValidator } from '../src/validator.js';
import { allowEmptyJsonBody } from '../src/utils.js';

export function createTestApp() {
  const app = Fastify();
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

  allowEmptyJsonBody(app);

  return app;
}
