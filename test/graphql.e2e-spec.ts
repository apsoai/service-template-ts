/**
 * GraphQL E2E: a service with "apiType": "graphql" in .apsorc boots the
 * GraphQL app module and serves /graphql over real HTTP.
 */
process.env.DATABASE_TYPE = 'pglite';
process.env.DATABASE_SYNC = 'true';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { useTempApsorc } from './fixtures/apsorc';

const mockLoaded: string[] = [];
jest.mock('../src/app.module.rest', () => {
  mockLoaded.push('./app.module.rest');
  return jest.requireActual('../src/app.module.rest');
});
jest.mock('../src/app.module.graphql', () => {
  mockLoaded.push('./app.module.graphql');
  return jest.requireActual('../src/app.module.graphql');
});

function gql(app: INestApplication, query: string, headers: Record<string, string> = {}) {
  return request(app.getHttpServer()).post('/graphql').set(headers).send({ query });
}

describe('GraphQL app (e2e)', () => {
  let app: INestApplication;
  const apsorc = useTempApsorc({ version: 2, apiType: 'graphql', entities: [], relationships: [] });

  beforeAll(async () => {
    apsorc.install();
    const { loadAppModule } = await import('../src/app-module.loader');
    const { configureNestApp } = await import('../src/config/nest-app.config');
    const { SecretResolver } = await import('./fixtures/secret.resolver');
    const { ApiKeyTestGuard } = await import('./fixtures/api-key-test.guard');
    const moduleFixture = await Test.createTestingModule({
      imports: [loadAppModule()],
      providers: [SecretResolver, ApiKeyTestGuard],
    }).compile();
    app = moduleFixture.createNestApplication();
    await configureNestApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    apsorc.remove();
  });

  it('[63.2] serves { health } at /graphql and /health over HTTP', async () => {
    expect(mockLoaded).toEqual(['./app.module.graphql']);

    const res = await gql(app, '{ health }');
    expect(res.status).toBe(200);
    expect(res.body.data.health).toBe('ok');

    const health = await request(app.getHttpServer()).get('/health');
    expect(health.status).toBe(200);
    expect(health.text).toBe('I am up!');
  });

  it('[63.5] gives guards the request through the GraphQL context', async () => {
    const refused = await gql(app, '{ secret }');
    expect(refused.body.errors[0].message).toBe('Forbidden resource');
    expect(refused.body.data).toBeNull();

    const allowed = await gql(app, '{ secret }', { 'x-api-key': 'test-key' });
    expect(allowed.body.errors).toBeUndefined();
    expect(allowed.body.data.secret).toBe('ok');
  });
});

describe('GraphQL module in the CLI shape (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const { configureNestApp } = await import('../src/config/nest-app.config');
    const { NoteAppModule } = await import('./fixtures/note/note-app.module');
    const moduleFixture = await Test.createTestingModule({
      imports: [NoteAppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await configureNestApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('[63.7] creates and lists a Note through the generated resolver', async () => {
    const created = await gql(
      app,
      'mutation { createOneNote(input: { note: { title: "First" } }) { id title } }',
    );
    expect(created.body.errors).toBeUndefined();
    expect(created.body.data.createOneNote.title).toBe('First');

    const listed = await gql(app, '{ notes { edges { node { title } } } }');
    expect(listed.body.errors).toBeUndefined();
    expect(listed.body.data.notes.edges[0].node.title).toBe('First');
  });

  it('[63.9] returns a GraphQL error for a database error in a resolver', async () => {
    const mutation =
      'mutation { createOneNote(input: { note: { title: "Same" } }) { id } }';
    const first = await gql(app, mutation);
    expect(first.body.errors).toBeUndefined();

    const second = await gql(app, mutation);
    expect(Array.isArray(second.body.errors)).toBe(true);
    expect(second.body.errors.length).toBeGreaterThan(0);
    for (const error of second.body.errors) {
      expect(error.message).not.toContain('switchToHttp');
      expect(error.message).not.toContain('Cannot read properties');
    }

    const health = await gql(app, '{ health }');
    expect(health.body.data.health).toBe('ok');
  });
});
