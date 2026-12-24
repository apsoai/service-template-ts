/**
 * Jest shim for "uuid". @ptc-org/nestjs-query-typeorm 10 depends on uuid 14,
 * which is an ES module only. Node 22 loads it with require(), but the Jest
 * module runtime cannot. test/jest-e2e.json maps "uuid" to this file. It is
 * used in tests only.
 */
import { randomUUID } from 'crypto';

export const NIL = '00000000-0000-0000-0000-000000000000';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function v4(): string {
  return randomUUID();
}

export function validate(value: unknown): boolean {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}
