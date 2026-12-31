# Apso TypeScript Service Template

The GitHub template behind every Apso TypeScript backend: NestJS, TypeORM, and PostgreSQL. `apso init --name my-api --language typescript` clones this repository, and `apso generate` turns your `.apsorc` schema into entities, controllers, services, and migrations inside it. The generated code is yours: Apache-2.0 licensed, no Apso SDK, no runtime dependency.

New to Apso? The [quickstart](https://docs.apso.ai/get-started/quickstart) goes from schema to running API in about ten minutes. All three language templates are listed at [apso.ai/templates](https://apso.ai/templates).

## Features

- NestJS-based service architecture
- Dual API support (REST and GraphQL)
- TypeORM integration with PostgreSQL
- Built-in authentication and authorization
- Health check endpoints
- Comprehensive testing setup
- OpenAPI/Swagger documentation
- Docker and docker-compose support
- AWS Lambda deployment ready
- Database seeding support
- Automatic migration management
- Built-in OpenTelemetry auto-instrumentation (per-request traces, off by default)

## Getting Started

### Prerequisites

- Node.js (version specified in .nvmrc)
- npm or yarn
- Docker and docker-compose (for local development)
- PostgreSQL

### Installation

1. This template is typically used via the APSO CLI. However, you can also use it directly:

```bash
# Clone the repository
git clone https://github.com/apsoai/service-template-ts.git

# Install dependencies
npm install
```

2. Set up your environment variables:

```bash
# Copy the example environment file
cp .env.example .env.local

# Edit the file with your configuration
nano .env.local
```

### Development

```bash
# Start the development server
npm run start:dev

# Run in watch mode
npm run start:dev

# Build for production
npm run build

# Run production build
npm run start:prod
```

### Database Management

```bash
# Create a new migration
npm run db:create --name=your-migration-name

# Generate migrations from entity changes
npm run db:generate

# Run migrations
npm run db:migrate

# Rollback last migration
npm run db:rollback

# Seed the database
npm run seed
```

### Testing

```bash
# Unit tests
npm run test

# E2E tests
npm run test:e2e

# Test coverage
npm run test:cov
```

### Docker Support

```bash
# Start the development environment
npm run compose

# View logs
npm run log

# Shut down containers
npm run shutdown
```

## Querying the API

List routes take the [PostgREST query syntax](https://docs.postgrest.org/en/v16/references/api/tables_views.html) and no other.

```bash
# Filter, choose columns, embed a related row, sort and page
curl -H "x-api-key: $APSO_API_KEY" \
  "http://localhost:3000/Projects?status=eq.open&select=id,title,organization(name)&order=id.desc&limit=20&offset=40"

# Any of several conditions
curl -H "x-api-key: $APSO_API_KEY" "http://localhost:3000/Projects?or=(status.eq.open,title.ilike.*urgent*)"

# Ask for the total
curl -i -H "x-api-key: $APSO_API_KEY" -H "Prefer: count=exact" "http://localhost:3000/Projects?limit=20"
# HTTP/1.1 206 Partial Content
# Content-Range: 0-19/42
```

- A filter is `column=operator.value`. Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like` and `ilike` (`*` is the wildcard), `in.(a,b)`, `is.null`, `is.not_null`, `is.true`, `is.false`. Put `not.` in front to negate.
- A list is a JSON array. The `Content-Range` response header gives the rows returned, and the total when the request sends `Prefer: count=exact`.
- With no `limit` a list returns 5 rows. When more exist the status is 206 and `Content-Range` has the total. The largest `limit` is 100.
- A filter on a related row needs the relation in `select`: `select=id,tasks!inner(title)&tasks.title=eq.Ship`.
- The older nestjsx parameters (`filter`, `join`, `sort`, `s`, `fields`, `page`, `per_page`, `cache`) get a 400 that names the PostgREST equivalent.
- MCP list tools take the same arguments.

The `/_docs` page lists the parameters of every route. What is supported and what is refused is listed in `docs/DIALECTS.md` of the `@apso/crud` package.

## REST or GraphQL

The `apiType` key in `.apsorc` sets the API that the service serves. `src/main.ts` and `src/lambda.ts` call `loadAppModule()` from `src/app-module.loader.ts`, which reads `.apsorc` at startup.

| `apiType` | App module | Endpoint |
| --- | --- | --- |
| absent or `"rest"` (default) | `src/app.module.rest.ts` | REST routes |
| `"graphql"` | `src/app.module.graphql.ts` | `POST /graphql` |

- The value is not case sensitive. Any other value, or a `.apsorc` that is not valid JSON, stops startup with an error that names the problem.
- Both modules serve `GET /health`. A GraphQL service also answers the query `{ health }` with `"ok"`.
- The GraphQL context is `{ req }`, so a guard reads the request with `GqlExecutionContext.create(context).getContext().req`.
- Apollo writes `src/schema.gql` only in local development. On Lambda, and when `NODE_ENV` is `production` or `test`, the schema stays in memory. The file is in `.gitignore`.
- Generated GraphQL modules use `@ptc-org/nestjs-query-graphql`, `@ptc-org/nestjs-query-typeorm` and `@ptc-org/nestjs-query-core` (major 7). The older `@nestjs-query/*` packages support only NestJS 8, and this template uses NestJS 10.

## File storage

Declare the buckets in `.apsorc`:

```json
{
  "storage": {
    "buckets": [{ "name": "documents", "public": false, "versioning": true }]
  }
}
```

The Apso storage API holds the files. Your service signs a token for one user and one tenant, and the token is valid for 300 seconds. The function is `createStorageToken` in `src/extensions/storage/storage-token.ts`.

Authenticate the user first. Take the subject and the tenant from the verified session, never from the request body or query. If your service has no tenants, pass `'default'`.

```ts
// src/extensions/documents/documents.service.ts
import { Injectable } from '@nestjs/common';
import { createStorageToken } from '../storage/storage-token';

@Injectable()
export class DocumentsService {
  // session is request.auth, which the generated auth guard sets
  async download(
    session: { userId: string; organizationId: string },
    file: { bucketId: string; objectId: string; versionId: string },
  ) {
    const { APSO_WORKSPACE_ID, SERVICE_ID, APSO_ENVIRONMENT } = process.env;
    const tenantId = session.organizationId;
    const token = await createStorageToken({ subject: session.userId, tenantId });
    const url =
      `${process.env.STORAGE_API_URL}/workspaces/${APSO_WORKSPACE_ID}/services/${SERVICE_ID}` +
      `/environments/${APSO_ENVIRONMENT}/tenants/${tenantId}/storage/buckets/${file.bucketId}` +
      `/objects/${file.objectId}/versions/${file.versionId}/download`;
    return fetch(url, { headers: { Authorization: `ApsoApplication ${token}` } });
  }
}
```

- The platform sets `APSO_WORKSPACE_ID`, `SERVICE_ID`, `APSO_ENVIRONMENT` and `APSO_STORAGE_SIGNING_KEY` on a deployed service. The first three give the path segments.
- You supply the base URL of the Apso storage API and the bucket ID. This example reads the URL from `STORAGE_API_URL`, a variable that you define.
- Check that the user can read the file before you sign. The storage API checks only the token and its tenant.
- Deploy the service after you enable storage, and after each rotation of the signing key. The new key applies on that deploy.

### Tested versions

| Component | Version |
| --- | --- |
| Template commit base | `14f7817` |
| `@apso/cli` | 2.2.1 |
| NestJS | 11.2.14 |
| `jose` | 5.10.0 |
| Node.js | 22.23.2 and 24.24.0 |
| Storage contract | `apso-platform-server` commit `f51a828c` |

`npm run test:e2e -- --testPathPattern=storage.e2e-spec` repeats the test. Set `APSO_CLI_PACKAGE` to test a different CLI version. These versions of the CLI do not validate the `storage` block.

## Project Structure

```
src/
├── config/           # Configuration modules and constants
├── migrations/       # Database migrations
├── seeders/         # Database seeders
├── test-module/     # Example module implementation
├── utils/           # Shared utilities
├── healthCheck/     # Health check endpoints
├── autogen/         # Auto-generated code (if any)
├── app.module.rest.ts    # REST API module configuration
├── app.module.graphql.ts # GraphQL API module configuration
├── app-module.loader.ts  # Picks the app module from apiType in .apsorc
├── tracing.ts       # OpenTelemetry bootstrap (imported first in main.ts / lambda.ts)
├── main.ts          # Application entry point
└── lambda.ts        # AWS Lambda handler
```

## API Documentation

- REST API documentation is available at `/api` when running in development mode
- GraphQL playground is available at `/graphql` when running in development mode

## Observability (OpenTelemetry)

Every service built from this template ships with OpenTelemetry auto-instrumentation wired in. When enabled, each incoming HTTP request becomes a trace/span with route, method, status, latency, DB queries, and errors, exported over OTLP HTTP to a collector you point it at (an OpenTelemetry Collector feeding a Grafana/Tempo stack, or Grafana Cloud's managed OTLP endpoint).

The export destination is never hardwired to an Apso endpoint. You own where telemetry goes.

### Off by default

Tracing is a no-op unless you turn it on. With no OTLP endpoint and no enable flag set, the instrumentation does not start, does not export anything, and cannot block startup on an unreachable collector. Local dev and CI run exactly as before.

### Enabling it

Set the OTLP endpoint (and optionally a service name):

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
export OTEL_SERVICE_NAME=my-api
npm run start:prod
```

You should see `[otel] tracing enabled (...)` on startup, and traces begin flowing to your collector.

### Environment variables

| Variable | Description | Default |
| --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP HTTP endpoint (OpenTelemetry Collector or Grafana Cloud). Setting this enables tracing. | unset (tracing off) |
| `OTEL_SERVICE_NAME` | `service.name` reported on every trace. | falls back to `APP_NAME`, then the package name |
| `APSO_TELEMETRY` | Set to `off` to disable tracing no matter what else is set. | unset |
| `OTEL_ENABLED` | Force-enable (`true`/`1`/`yes`) or force-disable (`false`/`0`/`no`), overriding endpoint detection. | unset |
| `APSO_TRACE_SQL` | Set to `true`/`1`/`yes` to keep SQL statement text, prepared statement names, and database error details on exported spans instead of stripping them (local debugging only; `pg` bound parameter values remain disabled via `enhancedDatabaseReporting: false`). | unset (stripped before export) |

Standard `OTEL_*` environment variables (headers, resource attributes, sampling) are honored by the OpenTelemetry SDK as well.

### How it is wired

`src/tracing.ts` builds a `NodeSDK` with `getNodeAutoInstrumentations()` (HTTP, NestJS, `pg`, TypeORM, and more) and an OTLP HTTP trace exporter wrapped with `wrapTraceExporter`. It is imported as the very first line of `src/main.ts` and `src/lambda.ts` so instrumentation loads before the libraries it patches. By default, SQL statement text, prepared statement names, bound query parameters, and database error details are stripped before export unless `APSO_TRACE_SQL` is enabled for local debugging, and `@opentelemetry/instrumentation-pg` is always configured with `enhancedDatabaseReporting: false` so bound PostgreSQL parameter values are never collected. The SDK is flushed on `SIGTERM`/`SIGINT` so in-flight spans are exported before the process exits.

## Contributing

We welcome contributions! Please see our [Contributing Guide](CONTRIBUTING.md) for details.

### Development Workflow

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Run tests
5. Submit a pull request

## Architecture Decisions

This template follows Domain-Driven Design principles and SOLID patterns:

- Clear separation of concerns
- Modular architecture
- Repository pattern for data access
- Dependency injection
- Configurable API layers (REST/GraphQL)

## License

This project is licensed under the Apache License 2.0. See the [LICENSE](LICENSE) file for details.

## Support

For support, please:

1. Check the project documentation
2. Open an issue on the GitHub repository
3. Contact the APSO team

## Acknowledgments

- Built on [NestJS](https://nestjs.com/)
- Inspired by best practices in microservice architecture
- Community contributions welcome!
