import { join } from 'path';

describe('buildGraphQLModuleOptions', () => {
  const saved = {
    lambda: process.env.AWS_LAMBDA_FUNCTION_NAME,
    nodeEnv: process.env.NODE_ENV,
  };

  function setEnv(name: string, value: string | undefined) {
    if (value === undefined || value === '') {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('./orm.config', () => ({
      typeOrmAsyncConfig: null,
      useNoDatabase: true,
    }));
  });

  afterEach(() => {
    jest.dontMock('./orm.config');
    setEnv('AWS_LAMBDA_FUNCTION_NAME', saved.lambda);
    setEnv('NODE_ENV', saved.nodeEnv);
  });

  it.each([
    ['svc', 'development', true],
    ['', 'production', true],
    ['', 'test', true],
    ['', 'development', 'local-file'],
  ])(
    '[63.8] AWS_LAMBDA_FUNCTION_NAME=%p NODE_ENV=%p sets autoSchemaFile to %p',
    async (lambda, nodeEnv, schemaFile) => {
      setEnv('AWS_LAMBDA_FUNCTION_NAME', lambda);
      setEnv('NODE_ENV', nodeEnv);
      const { buildGraphQLModuleOptions } = await import('./app.module.graphql');

      const options = buildGraphQLModuleOptions();

      expect(options.autoSchemaFile).toEqual(
        schemaFile === 'local-file'
          ? join(process.cwd(), 'src/schema.gql')
          : schemaFile,
      );
      const req = { headers: { 'x-api-key': 'k' } };
      expect((options.context as any)({ req, res: {} })).toEqual({ req });
    },
  );
});
