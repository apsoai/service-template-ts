import { UseGuards } from '@nestjs/common';
import { Query, Resolver } from '@nestjs/graphql';
import { ApiKeyTestGuard } from './api-key-test.guard';

/** Test resolver with one query behind ApiKeyTestGuard. */
@Resolver()
export class SecretResolver {
  @UseGuards(ApiKeyTestGuard)
  @Query(() => String)
  secret(): string {
    return 'ok';
  }
}
