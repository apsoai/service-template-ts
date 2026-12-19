/**
 * Smoke E2E: the scaffolded app boots on the in-memory pglite database and
 * serves /health. Runs with the published @apso/crud packages. This is the
 * template's minimal proof that a generated service actually starts.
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

describe('App (e2e)', () => {
  let app: INestApplication;
  const apsorc = useTempApsorc({ version: 2, entities: [], relationships: [] });

  beforeAll(async () => {
    apsorc.install();
    const { loadAppModule } = await import('../src/app-module.loader');
    const { configureNestApp } = await import('../src/config/nest-app.config');
    const moduleFixture = await Test.createTestingModule({
      imports: [loadAppModule()],
    }).compile();
    app = moduleFixture.createNestApplication();
    await configureNestApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    apsorc.remove();
  });

  it('[63.1] boots the REST app module by default and serves /health but not /graphql', async () => {
    expect(mockLoaded).toEqual(['./app.module.rest']);

    const health = await request(app.getHttpServer()).get('/health');
    expect(health.status).toBe(200);
    expect(health.text).toBe('I am up!');

    const graphql = await request(app.getHttpServer())
      .post('/graphql')
      .send({ query: '{ health }' });
    expect(graphql.status).toBe(404);
  });
});
