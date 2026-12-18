import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';

/** Test guard: reads req from the GraphQL context and needs x-api-key "test-key". */
@Injectable()
export class ApiKeyTestGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { req } = GqlExecutionContext.create(context).getContext();
    return req?.headers?.['x-api-key'] === 'test-key';
  }
}
