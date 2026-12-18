/**
 * Picks the app module from the "apiType" in .apsorc: "rest" (the default)
 * or "graphql". The entry files (main.ts, lambda.ts) call loadAppModule()
 * so a GraphQL scaffold boots the GraphQL module and a REST scaffold boots
 * the REST module as before.
 *
 * Unlike getApsorc(), a .apsorc that cannot be read or parsed is an error
 * here: falling back to REST would boot a GraphQL service with the wrong API.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Type } from '@nestjs/common';

export type ApiType = 'rest' | 'graphql';

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads .apsorc from process.cwd() on each call. */
export function getApiType(): ApiType {
  const file = path.resolve(process.cwd(), '.apsorc');
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return 'rest';
    }
    throw new Error(`Cannot read .apsorc: ${reason(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Cannot read .apsorc: ${reason(error)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Cannot read .apsorc: the root is not a JSON object');
  }

  if (!Object.prototype.hasOwnProperty.call(parsed, 'apiType')) {
    return 'rest';
  }
  const value = (parsed as Record<string, unknown>).apiType;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'rest' || normalized === 'graphql') {
      return normalized;
    }
  }
  throw new Error(
    `Unsupported apiType ${JSON.stringify(value)} in .apsorc. Use "rest" or "graphql".`,
  );
}

/** The AppModule class for this service's apiType. Loads only that module. */
export function loadAppModule(): Type<unknown> {
  if (getApiType() === 'graphql') {
    // Deliberate conditional require: a REST service must not load the
    // GraphQL module and its packages, and the reverse.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('./app.module.graphql').AppModule;
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('./app.module.rest').AppModule;
}
