import { generateKeyPairSync, KeyObject } from 'crypto';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import { createStorageToken } from './storage-token';

function ecKeyPair(namedCurve: string): { privateKey: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve });
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey,
  };
}

/** The base64 text of a PEM key on one line, without the header and the footer. */
function pemBody(pem: string): string {
  return pem.trim().split('\n').slice(1, -1).join('');
}

async function rejection(input: unknown): Promise<Error> {
  try {
    await createStorageToken(input as { subject: string; tenantId: string });
  } catch (error) {
    return error as Error;
  }
  throw new Error('createStorageToken did not reject');
}

describe('createStorageToken', () => {
  const originalEnv = process.env;
  const signingKey = ecKeyPair('P-256');
  const p384Key = ecKeyPair('P-384');

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      SERVICE_ID: '10',
      APSO_SERVICE_ID: 'stack-abc123',
      APSO_ENVIRONMENT: 'staging',
      APSO_STORAGE_SIGNING_KEY: signingKey.privateKey,
    };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('[85.8] signs a token with the claims of the storage contract', async () => {
    const before = Math.floor(Date.now() / 1000);
    const token = await createStorageToken({ subject: 'u1', tenantId: 'tenant-a' });
    const after = Math.floor(Date.now() / 1000);

    const { payload } = await jwtVerify(token, signingKey.publicKey, {
      algorithms: ['ES256'],
    });
    expect(decodeProtectedHeader(token).alg).toBe('ES256');
    expect(payload).toEqual({
      iss: 'apso:service:10:staging',
      aud: 'apso-storage',
      serviceId: '10',
      environmentId: 'staging',
      sub: 'u1',
      tenantId: 'tenant-a',
      iat: expect.any(Number),
      exp: (payload.iat as number) + 300,
    });
    expect(payload.iat).toBeGreaterThanOrEqual(before);
    expect(payload.iat).toBeLessThanOrEqual(after);
  });

  it.each([
    ['APSO_STORAGE_SIGNING_KEY', 'an empty value', ''],
    ['APSO_STORAGE_SIGNING_KEY', 'no value', undefined],
    ['APSO_STORAGE_SIGNING_KEY', 'not-a-key', 'not-a-key'],
    ['APSO_STORAGE_SIGNING_KEY', 'a P-384 key', p384Key.privateKey],
    ['SERVICE_ID', 'an empty value', ''],
    ['SERVICE_ID', 'no value', undefined],
    ['SERVICE_ID', 'stack-abc123', 'stack-abc123'],
    ['APSO_ENVIRONMENT', 'an empty value', ''],
    ['APSO_ENVIRONMENT', 'no value', undefined],
    ['APSO_ENVIRONMENT', 'staging:x', 'staging:x'],
  ])('[85.9] refuses to sign when %s has %s', async (variable, _label, value) => {
    if (value === undefined) delete process.env[variable];
    else process.env[variable] = value;

    const error = await rejection({ subject: 'u1', tenantId: 'tenant-a' });

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain(variable);
    expect(error).not.toHaveProperty('cause');
    const text = `${String(error)}\n${error.stack}`;
    if (value) expect(text).not.toContain(value);
    for (const key of [signingKey, p384Key]) {
      expect(text).not.toContain(pemBody(key.privateKey));
      expect(text).not.toContain(key.privateKey);
    }
  });

  it('[85.10] refuses to sign for a subject or tenant that is not valid', async () => {
    for (const tenantId of [undefined, '', 'a/b', 'a'.repeat(129), 42, ['tenant-a']]) {
      const error = await rejection({ subject: 'u1', tenantId });
      expect(error.message).toContain('tenantId');
    }
    for (const subject of [undefined, '', ' ', 42]) {
      const error = await rejection({ subject, tenantId: 'tenant-a' });
      expect(error.message).toContain('subject');
    }
  });
});
