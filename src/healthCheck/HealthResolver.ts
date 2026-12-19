import { Query, Resolver } from '@nestjs/graphql';

/**
 * GraphQL health query. It also gives the schema a Query type when the
 * service has no entities, which Apollo needs to start.
 */
@Resolver()
export class HealthResolver {
  @Query(() => String)
  health(): string {
    return 'ok';
  }
}
