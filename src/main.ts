// Must be the very first import: OpenTelemetry has to patch http/pg/typeorm
// before Nest and those libraries load. Safe no-op when OTel is disabled.
import './tracing';
import { NestFactory } from '@nestjs/core';
import { useApsoLogging } from '@apso/logging';
import { loadAppModule } from './app-module.loader';
import { configureNestApp } from './config/nest-app.config';

async function bootstrap() {
  // "apiType" in .apsorc picks the REST or the GraphQL app module.
  const AppModule = loadAppModule();
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  // One JSON line per request with who called, and a request id on every line.
  useApsoLogging(app);
  await configureNestApp(app);
  await app.listen(process.env.APP_PORT || 3000);
}

bootstrap();
