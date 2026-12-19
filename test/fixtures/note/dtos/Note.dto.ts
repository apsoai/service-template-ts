/* eslint @typescript-eslint/no-unused-vars: "off" */
// Test fixture: the decorators that the CLI gql-dto-graphql.eta template
// writes, with the @ptc-org package names.
import { ObjectType, Field, Int } from '@nestjs/graphql';
import { FilterableField, IDField } from '@ptc-org/nestjs-query-graphql';

@ObjectType('Note')
export class NoteDTO {
  // The CLI writes @IDField(() => Int) with no options. The default create
  // input of @ptc-org/nestjs-query-graphql copies every DTO field, so that
  // shape makes "id" required in createOneNote. The database generates the
  // id, so the fixture marks it nullable. The CLI GraphQL child must fix this.
  @IDField(() => Int, { nullable: true })
  id!: number;

  @FilterableField(() => String, { nullable: false })
  title: string;
}
