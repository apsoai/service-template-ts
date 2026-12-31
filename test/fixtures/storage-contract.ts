/**
 * Local check of the Apso storage contract for application tokens.
 *
 * Source: apsoai/apso-platform-server at commit f51a828c, files
 * docs/storage-api-contract.md and
 * src/extensions/Storage/storage-metadata-auth.ts (verifyMetadataApplication).
 * It serves only the download route, for one file.
 */
import { KeyObject } from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import { jwtVerify, JWTPayload } from 'jose';

const WORKSPACE_ID = '42';
const SERVICE_ID = '10';
const ENVIRONMENT = 'staging';
const BUCKET_ID = '11111111-1111-4111-8111-111111111111';
const OBJECT_ID = '22222222-2222-4222-8222-222222222222';
const VERSION_ID = '33333333-3333-4333-8333-333333333333';

export interface StorageContract {
  /** Download URL of the file for a tenant in the path. */
  downloadUrl(tenant: string): string;
  /** Sets the clock of the token check. Without a date, it is the system clock. */
  setClock(date?: Date): void;
  close(): Promise<void>;
}

export async function startStorageContract(options: {
  publicKey: KeyObject;
  tenant: string;
  bytes: Buffer;
}): Promise<StorageContract> {
  let clock: Date | undefined;

  const downloadPath = (tenant: string) =>
    `/workspaces/${WORKSPACE_ID}/services/${SERVICE_ID}/environments/${ENVIRONMENT}` +
    `/tenants/${tenant}/storage/buckets/${BUCKET_ID}/objects/${OBJECT_ID}` +
    `/versions/${VERSION_ID}/download`;

  async function verify(authorization: string | undefined): Promise<JWTPayload | undefined> {
    const token = /^ApsoApplication ([^\s]+)$/i.exec(authorization ?? '')?.[1];
    if (!token) return undefined;
    try {
      const { payload } = await jwtVerify(token, options.publicKey, {
        algorithms: ['ES256'],
        issuer: `apso:service:${SERVICE_ID}:${ENVIRONMENT}`,
        audience: 'apso-storage',
        clockTolerance: 0,
        requiredClaims: ['exp', 'sub'],
        currentDate: clock,
      });
      const valid =
        typeof payload.sub === 'string' &&
        payload.sub.trim() !== '' &&
        payload.serviceId === SERVICE_ID &&
        payload.environmentId === ENVIRONMENT;
      return valid ? payload : undefined;
    } catch {
      return undefined;
    }
  }

  const server = http.createServer(async (req, res) => {
    const refuse = (statusCode: number, message: string) => {
      res.writeHead(statusCode, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ statusCode, message }));
    };
    const pathTenant = /\/tenants\/([^/]+)\//.exec(req.url ?? '')?.[1] ?? '';
    if (req.method !== 'GET' || req.url !== downloadPath(pathTenant)) {
      return refuse(404, 'Route not found');
    }
    const payload = await verify(req.headers.authorization);
    if (!payload) return refuse(401, 'Authentication required');
    // Only an absent claim selects the default tenant.
    const tokenTenant = 'tenantId' in payload ? payload.tenantId : 'default';
    if (tokenTenant !== pathTenant || pathTenant !== options.tenant) {
      return refuse(404, 'Storage target not found');
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(options.bytes);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;

  return {
    downloadUrl: (tenant) => `http://127.0.0.1:${port}${downloadPath(tenant)}`,
    setClock: (date) => {
      clock = date;
    },
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
