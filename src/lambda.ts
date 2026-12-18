// Must be the very first import: OpenTelemetry has to patch http/pg/typeorm
// before Nest and those libraries load. Safe no-op when OTel is disabled.
import './tracing';
import type { INestApplication } from '@nestjs/common';
import { configure as serverlessExpress } from '@vendia/serverless-express';
import { NestFactory } from '@nestjs/core';
import { useApsoLogging } from '@apso/logging';
import { loadAppModule } from './app-module.loader';
import { configureNestApp } from './config/nest-app.config';
import { runWithDataSourceCleanup } from './config/datasource-lifecycle';

export type LambdaHandler = (event: any, context: any) => Promise<any>;

let cachedServer: LambdaHandler | undefined;
let bootstrapPromise: Promise<LambdaHandler> | undefined;

async function createServer(): Promise<LambdaHandler> {
  // "apiType" in .apsorc picks the REST or the GraphQL app module. An error
  // here rejects bootstrap(), and the next call tries again.
  const AppModule = loadAppModule();
  return runWithDataSourceCleanup(async () => {
    let nestApp: INestApplication | undefined;
    try {
      nestApp = await NestFactory.create(AppModule, {
        bufferLogs: true,
        abortOnError: false,
      });
      // One JSON line per request with who called, and a request id on every line.
      useApsoLogging(nestApp);
      await configureNestApp(nestApp);
      await nestApp.init();
      cachedServer = serverlessExpress({
        app: nestApp.getHttpAdapter().getInstance(),
      }) as unknown as LambdaHandler;
      return cachedServer;
    } catch (error) {
      cachedServer = undefined;
      if (typeof nestApp?.close === 'function') {
        try {
          await nestApp.close();
        } catch {
          // Best-effort cleanup; preserve the original initialization error.
        }
      }
      throw error;
    }
  });
}

export function bootstrap(): Promise<LambdaHandler> {
  if (cachedServer) {
    return Promise.resolve(cachedServer);
  }
  if (!bootstrapPromise) {
    const pending = createServer().finally(() => {
      if (bootstrapPromise === pending) {
        bootstrapPromise = undefined;
      }
    });
    bootstrapPromise = pending;
  }
  return bootstrapPromise;
}

export const handler = async (event: any, context: any): Promise<any> => {
  const server = await bootstrap();
  return server(event, context);
};
