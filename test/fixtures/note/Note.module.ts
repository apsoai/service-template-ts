// Test fixture: a copy of the CLI module-graphql.eta template output for
// the Note entity, with the @ptc-org package names.
import { Module } from '@nestjs/common';
import { Note } from './Note.entity';
import { NestjsQueryGraphQLModule } from '@ptc-org/nestjs-query-graphql';
import { NestjsQueryTypeOrmModule } from '@ptc-org/nestjs-query-typeorm';
import { NoteDTO } from './dtos/Note.dto';

@Module({
  imports: [
    NestjsQueryGraphQLModule.forFeature({
      imports: [NestjsQueryTypeOrmModule.forFeature([Note])],
      resolvers: [{ DTOClass: NoteDTO, EntityClass: Note }],
    }),
  ],
})
export class NoteModule {}
