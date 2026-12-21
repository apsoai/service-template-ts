import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PGliteDriver } = require('typeorm-pglite');
import { HealthCheckController } from '../../../src/healthCheck/HealthCheckController';
import { NoteRest } from './NoteRest.entity';
import { NoteRestController } from './NoteRest.controller';
import { NoteRestService } from './NoteRest.service';

/** Test root module: the REST Note CRUD fixture on pglite and the health route. */
@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres',
      driver: new PGliteDriver().driver,
      entities: [NoteRest],
      synchronize: true,
    }),
    TypeOrmModule.forFeature([NoteRest]),
  ],
  controllers: [HealthCheckController, NoteRestController],
  providers: [NoteRestService],
})
export class NoteRestAppModule {}
