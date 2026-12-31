import { importPKCS8, SignJWT } from 'jose';

const ALGORITHM = 'ES256';
const AUDIENCE = 'apso-storage';
const TOKEN_LIFE_SECONDS = 300;

/** Returns the variable, or throws an error that never contains its value. */
function readVariable(name: string, pattern: RegExp, rule: string): string {
  const value = process.env[name];
  if (!value || !pattern.test(value)) {
    throw new Error(`${name} is absent or not valid. It must be ${rule}.`);
  }
  return value;
}

/**
 * Signs the short application token that the Apso storage API accepts.
 * Send it in the header "Authorization: ApsoApplication <token>".
 *
 * WARNING: Take subject and tenantId from the verified session of the user.
 * Never take them from the request body or query. A caller that selects the
 * tenant can read the files of each tenant.
 *
 * A service without tenants passes the tenantId "default".
 */
export async function createStorageToken({
  subject,
  tenantId,
}: {
  subject: string;
  tenantId: string;
}): Promise<string> {
  if (typeof subject !== 'string' || !subject.trim()) {
    throw new Error('subject must be a string that is not blank.');
  }
  if (typeof tenantId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(tenantId)) {
    throw new Error(
      'tenantId must have 1 to 128 characters. Use only letters, digits, "_" and "-".',
    );
  }

  // Read on each call, because a service without storage must start.
  // SERVICE_ID is the numeric ID. APSO_SERVICE_ID is the stack ID, and the
  // storage API refuses a token that has it.
  const serviceId = readVariable('SERVICE_ID', /^[1-9]\d*$/, 'the numeric service ID');
  const environmentId = readVariable(
    'APSO_ENVIRONMENT',
    /^(staging|production)$/,
    'staging or production',
  );
  const signingKey = readVariable('APSO_STORAGE_SIGNING_KEY', /\S/, 'an ES256 key in PKCS#8 PEM');

  const issuedAt = Math.floor(Date.now() / 1000);
  try {
    const key = await importPKCS8(signingKey, ALGORITHM);
    // A key for a different curve passes the import and fails here.
    return await new SignJWT({ serviceId, environmentId, tenantId })
      .setProtectedHeader({ alg: ALGORITHM })
      .setIssuer(`apso:service:${serviceId}:${environmentId}`)
      .setAudience(AUDIENCE)
      .setSubject(subject)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + TOKEN_LIFE_SECONDS)
      .sign(key);
  } catch {
    // The jose error can describe the key, so it does not go to the caller.
    throw new Error(
      'APSO_STORAGE_SIGNING_KEY is not valid. It must be an ES256 key in PKCS#8 PEM.',
    );
  }
}
