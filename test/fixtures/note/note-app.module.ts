import { Module } from '@nestjs/common';
import { GraphQLModule } from '@nestjs/graphql';
import { ApolloDriverConfig } from '@nestjs/apollo';
import { TypeOrmModule } from '@nestjs/typeorm';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PGliteDriver } = require('typeorm-pglite');
import { buildGraphQLModuleOptions } from '../../../src/app.module.graphql';
import { HealthResolver } from '../../../src/healthCheck/HealthResolver';
import { Note } from './Note.entity';
import { NoteModule } from './Note.module';

/** Test root module: the template GraphQL options, the Note fixture module and pglite. */
@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      driver: new PGliteDriver().driver,
      entities: [Note],
      synchronize: true,
    }),
    GraphQLModule.forRoot<ApolloDriverConfig>(buildGraphQLModuleOptions()),
    NoteModule,
  ],
  providers: [HealthResolver],
})
export class NoteAppModule {}
