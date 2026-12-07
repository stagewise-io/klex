import {
  createLocalJWKSet,
  errors,
  exportJWK,
  generateKeyPair,
  type JWTPayload,
  SignJWT,
} from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  type CloudTokenTrust,
  createDiagnosticsTokenVerifier,
  DiagnosticsTokenError,
} from './token';

const CLOUD = 'https://cloud.example';
const CLIENT_ID = 'agent-client-1';
let privateKey: CryptoKey;
let otherKey: CryptoKey;
let keys: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA');
  privateKey = pair.privateKey;
  otherKey = (await generateKeyPair('EdDSA')).privateKey;
  keys = createLocalJWKSet({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'EdDSA' }],
  });
});

function cloud(overrides: Partial<CloudTokenTrust> = {}): CloudTokenTrust {
  return {
    isCloudEnabled: () => true,
    getCloudBaseUrl: () => `${CLOUD}/`,
    getEnrollmentState: () => ({ clientId: CLIENT_ID }),
    ...overrides,
  };
}

const now = () => Math.floor(Date.now() / 1000);

function claims(overrides: Record<string, unknown> = {}): JWTPayload {
  return {
    iss: `${CLOUD}/api/auth`,
    aud: `urn:stagewise:agent:${CLIENT_ID}`,
    sub: 'admin-1',
    jti: 'token-1',
    scope: 'openid diagnostics:read',
    platform_admin: true,
    reason: '  Customer ticket #42  ',
    email: 'ops@stagewise.io',
    iat: now(),
    exp: now() + 600,
    ...overrides,
  };
}

async function sign(payload: JWTPayload, key = privateKey): Promise<string> {
  const clean = Object.fromEntries(
    Object.entries(payload).filter(([, value]) => value !== undefined),
  );
  return new SignJWT(clean)
    .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
    .sign(key);
}

async function failure(
  authorization: string | undefined,
  trust = cloud(),
): Promise<string> {
  const verifier = createDiagnosticsTokenVerifier({ cloud: trust, keys });
  try {
    await verifier.verify(authorization);
  } catch (error) {
    if (error instanceof DiagnosticsTokenError) return error.failure;
    throw error;
  }
  return 'accepted';
}

describe('diagnostics token verification', () => {
  it('accepts a platform-admin diagnostics token for this bot', async () => {
    const verifier = createDiagnosticsTokenVerifier({ cloud: cloud(), keys });
    await expect(
      verifier.verify(`Bearer ${await sign(claims())}`),
    ).resolves.toEqual({
      adminId: 'admin-1',
      adminEmail: 'ops@stagewise.io',
      reason: 'Customer ticket #42',
      tokenId: 'token-1',
    });
    await expect(
      verifier.verify(
        `bearer ${await sign(
          claims({
            scope: ['diagnostics:read'],
            aud: ['other', `urn:stagewise:agent:${CLIENT_ID}`],
            email: undefined,
          }),
        )}`,
      ),
    ).resolves.toMatchObject({ adminEmail: null });
  });

  it.each([
    ['another bot', { aud: 'urn:stagewise:agent:other-client' }],
    ['a bare client id audience', { aud: CLIENT_ID }],
    ['a foreign issuer', { iss: 'https://evil.example/api/auth' }],
    ['an expired token', { iat: now() - 120, exp: now() - 60 }],
    ['a token not yet valid', { nbf: now() + 60 }],
    ['a lifetime over 15 minutes', { exp: now() + 16 * 60 }],
    ['a missing reason', { reason: undefined }],
    ['a blank reason', { reason: '   ' }],
    ['a missing jti', { jti: undefined }],
    ['a missing subject', { sub: undefined }],
    ['a missing iat', { iat: undefined }],
    ['a non-numeric iat', { iat: 'bad' }],
  ])('rejects %s as invalid_token', async (_name, overrides) => {
    expect(await failure(`Bearer ${await sign(claims(overrides))}`)).toBe(
      'invalid_token',
    );
  });

  it.each([
    ['without the diagnostics scope', { scope: 'openid agent:access' }],
    ['without a scope', { scope: undefined }],
    ['from a non-admin', { platform_admin: false }],
    ['with a string admin flag', { platform_admin: 'true' }],
  ])(
    'rejects a valid Cloud token %s as insufficient_scope',
    async (_name, overrides) => {
      expect(await failure(`Bearer ${await sign(claims(overrides))}`)).toBe(
        'insufficient_scope',
      );
    },
  );

  it('rejects forged, missing and malformed tokens and unenrolled bots', async () => {
    expect(await failure(`Bearer ${await sign(claims(), otherKey)}`)).toBe(
      'invalid_token',
    );
    expect(await failure(undefined)).toBe('invalid_token');
    expect(await failure('Basic abc')).toBe('invalid_token');
    expect(await failure('Bearer not.a.jwt')).toBe('invalid_token');
    const token = `Bearer ${await sign(claims())}`;
    expect(
      await failure(
        token,
        cloud({ getEnrollmentState: () => ({ clientId: null }) }),
      ),
    ).toBe('invalid_token');
    expect(await failure(token, cloud({ isCloudEnabled: () => false }))).toBe(
      'invalid_token',
    );
  });

  it.each([
    ['a network error', new TypeError('fetch failed')],
    ['a timeout', new errors.JWKSTimeout()],
    ['a non-200 response', new errors.JOSEError('Expected 200 OK')],
    ['a malformed key set', new errors.JWKSInvalid()],
  ])('reports %s fetching Cloud keys as unavailable', async (_name, error) => {
    const verifier = createDiagnosticsTokenVerifier({
      cloud: cloud(),
      keys: async () => {
        throw error;
      },
    });
    await expect(
      verifier.verify(`Bearer ${await sign(claims())}`),
    ).rejects.toMatchObject({ failure: 'unavailable' });
  });

  it('still rejects a token whose key id Cloud does not publish', async () => {
    const verifier = createDiagnosticsTokenVerifier({
      cloud: cloud(),
      keys: async () => {
        throw new errors.JWKSNoMatchingKey();
      },
    });
    await expect(
      verifier.verify(`Bearer ${await sign(claims())}`),
    ).rejects.toMatchObject({ failure: 'invalid_token' });
  });
});
