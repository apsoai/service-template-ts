import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule } from '@nestjs/config';
import { typeOrmAsyncConfig, useNoDatabase } from './orm.config';
import { HealthCheckController } from './healthCheck/HealthCheckController';
import { HealthResolver } from './healthCheck/HealthResolver';
import * as autogen from './autogen';
import { GraphQLModule } from '@nestjs/graphql';
import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { join } from 'path';

/**
 * Apollo options. The schema is written to src/schema.gql only in local
 * development. On Lambda, in production and in tests it stays in memory,
 * because those file systems are read-only or must stay clean.
 */
export function buildGraphQLModuleOptions(): ApolloDriverConfig {
  const nodeEnv = process.env.NODE_ENV;
  const schemaInMemory =
    Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME) ||
    nodeEnv === 'production' ||
    nodeEnv === 'test';
  return {
    driver: ApolloDriver,
    autoSchemaFile: schemaInMemory ? true : join(process.cwd(), 'src/schema.gql'),
    // resolvers: extendedScalarResolvers,
    sortSchema: true,
    // Guards read the request from the GraphQL context.
    context: ({ req }) => ({ req }),
  };
}

const imports = [
  ConfigModule.forRoot({ isGlobal: true }),
  // Only include TypeOrmModule if we have a database configured
  ...(useNoDatabase || !typeOrmAsyncConfig ? [] : [TypeOrmModule.forRootAsync(typeOrmAsyncConfig)]),
  GraphQLModule.forRoot<ApolloDriverConfig>(buildGraphQLModuleOptions()),
  // Load entity modules only after GraphQL generation and when a database exists.
  ...(useNoDatabase || !('extendedScalarResolvers' in autogen) ? [] : autogen.default),
];

@Module({
  imports,
  controllers: [HealthCheckController],
  providers: [HealthResolver],
})
export class AppModule {}
