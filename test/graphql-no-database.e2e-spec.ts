/**
 * GraphQL E2E with DATABASE_TYPE=none: the GraphQL app module starts with no
 * TypeORM DataSource.
 */
process.env.DATABASE_TYPE = 'none';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import * as request from 'supertest';
import { useTempApsorc } from './fixtures/apsorc';

describe('GraphQL app with no database (e2e)', () => {
  let app: INestApplication;
  const apsorc = useTempApsorc({ version: 2, apiType: 'graphql', entities: [], relationships: [] });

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

  it('[63.12] answers { health } with no TypeORM DataSource', async () => {
    const res = await request(app.getHttpServer())
      .post('/graphql')
      .send({ query: '{ health }' });
    expect(res.body.data.health).toBe('ok');

    expect(() => app.get(getDataSourceToken(), { strict: false })).toThrow();
  });
});
