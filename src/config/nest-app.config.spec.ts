import { Controller, Get, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { configureNestApp, parseAllowedOrigins } from './nest-app.config';

@Controller()
class HealthController {
  @Get('health')
  health() {
    return { status: 'ok' };
  }
}

const LISTED = 'http://localhost:3000,https://app.example.com';

describe('configureNestApp CORS', () => {
  const saved = process.env.ALLOWED_ORIGINS;
  let app: INestApplication | undefined;
  let enableCors: jest.SpyInstance | undefined;

  async function buildApp(allowedOrigins: string | undefined): Promise<INestApplication> {
    if (allowedOrigins === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = allowedOrigins;
    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    enableCors = jest.spyOn(app, 'enableCors');
    await configureNestApp(app);
    await app.init();
    return app;
  }

  afterEach(async () => {
    if (saved === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = saved;
    enableCors?.mockRestore();
    enableCors = undefined;
    await app?.close();
    app = undefined;
  });

  function hasNoCorsHeaders(res: request.Response) {
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  }

  it('[64.1] answers a preflight from a listed origin with that origin in Access-Control-Allow-Origin', async () => {
    const nest = await buildApp(LISTED);
    const res = await request(nest.getHttpServer())
      .options('/health')
      .set('Origin', 'https://app.example.com')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['access-control-allow-methods']).toContain('POST');
    const allowHeaders = String(res.headers['access-control-allow-headers']).toLowerCase();
    expect(allowHeaders).toContain('authorization');
    expect(allowHeaders).toContain('content-type');
  });

  it('[64.2] returns Access-Control-Allow-Origin on a GET from a listed origin', async () => {
    const nest = await buildApp(LISTED);
    const res = await request(nest.getHttpServer()).get('/health').set('Origin', 'http://localhost:3000');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['vary']).toContain('Origin');
  });

  it('[64.3] sends no Access-Control-Allow-Origin header to an origin that is not listed', async () => {
    const nest = await buildApp(LISTED);
    const get = await request(nest.getHttpServer()).get('/health').set('Origin', 'https://evil.example.com');
    const preflight = await request(nest.getHttpServer())
      .options('/health')
      .set('Origin', 'https://evil.example.com')
      .set('Access-Control-Request-Method', 'GET');
    expect(get.status).toBe(200);
    for (const res of [get, preflight]) {
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(Object.values(res.headers)).not.toContain('*');
    }
  });

  it('[64.4] sends no CORS headers when ALLOWED_ORIGINS is unset', async () => {
    const nest = await buildApp(undefined);
    const preflight = await request(nest.getHttpServer())
      .options('/health')
      .set('Origin', 'http://localhost:3000')
      .set('Access-Control-Request-Method', 'GET');
    const get = await request(nest.getHttpServer()).get('/health').set('Origin', 'http://localhost:3000');
    expect(enableCors).not.toHaveBeenCalled();
    hasNoCorsHeaders(preflight);
    hasNoCorsHeaders(get);
  });

  it('[64.5] trims spaces and ignores empty entries in ALLOWED_ORIGINS', async () => {
    const raw = ' http://localhost:3000 , ,https://app.example.com ';
    const nest = await buildApp(raw);
    const res = await request(nest.getHttpServer()).get('/health').set('Origin', 'https://app.example.com');
    expect(res.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(parseAllowedOrigins(raw)).toEqual(['http://localhost:3000', 'https://app.example.com']);
  });

  it.each(['', ' ', ',   ,'])(
    '[64.6] sends no CORS headers when ALLOWED_ORIGINS has no entries (%j)',
    async (value) => {
      const nest = await buildApp(value);
      const preflight = await request(nest.getHttpServer())
        .options('/health')
        .set('Origin', 'http://localhost:3000')
        .set('Access-Control-Request-Method', 'GET');
      const get = await request(nest.getHttpServer()).get('/health').set('Origin', 'http://localhost:3000');
      expect(enableCors).not.toHaveBeenCalled();
      hasNoCorsHeaders(preflight);
      hasNoCorsHeaders(get);
      expect(parseAllowedOrigins(value)).toEqual([]);
    },
  );

  it('[64.8] never allows a wildcard origin', async () => {
    const nest = await buildApp('http://localhost:3000,*');
    const star = await request(nest.getHttpServer()).get('/health').set('Origin', '*');
    const evil = await request(nest.getHttpServer()).get('/health').set('Origin', 'https://evil.example.com');
    expect(parseAllowedOrigins('http://localhost:3000,*')).toEqual(['http://localhost:3000']);
    expect(parseAllowedOrigins('*')).toEqual([]);
    expect(star.headers['access-control-allow-origin']).toBeUndefined();
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });
});
