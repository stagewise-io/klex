import {
  createRemoteJWKSet,
  errors,
  type JWTPayload,
  type JWTVerifyGetKey,
  jwtVerify,
} from 'jose';

import type { DiagnosticsReader } from './types';

export const DIAGNOSTICS_READ_SCOPE = 'diagnostics:read';
/** Longest accepted `exp - iat`; Cloud mints a token per admin read session. */
export const MAX_DIAGNOSTICS_TOKEN_LIFETIME_SECONDS = 15 * 60;
const MAX_REASON_LENGTH = 1_000;
/** The algorithms Klex Cloud signs with, as accepted by `klex-machine`. */
const ALGORITHMS = ['EdDSA', 'Ed25519', 'ES256', 'ES384', 'ML-DSA-65'];

export type DiagnosticsTokenFailure =
  /** Missing, malformed, unsigned by Cloud, expired or for another bot. */
  | 'invalid_token'
  /** A valid Cloud token without the platform-admin diagnostics grant. */
  | 'insufficient_scope'
  /** Cloud's signing keys could not be fetched; the token may be valid. */
  | 'unavailable';

export class DiagnosticsTokenError extends Error {
  constructor(
    readonly failure: DiagnosticsTokenFailure,
    message: string,
  ) {
    super(message);
    this.name = 'DiagnosticsTokenError';
  }
}

export interface DiagnosticsTokenVerifier {
  /** Verifies an `Authorization` header value; throws {@link DiagnosticsTokenError}. */
  verify(authorization: string | undefined): Promise<DiagnosticsReader>;
}

export interface CloudTokenTrust {
  isCloudEnabled(): boolean;
  getCloudBaseUrl(): string;
  getEnrollmentState(): { clientId: string | null };
}

export interface DiagnosticsTokenVerifierDependencies {
  cloud: CloudTokenTrust;
  /** Overrides the Cloud JWKS, for tests. */
  keys?: JWTVerifyGetKey;
}

function hasScope(payload: JWTPayload, scope: string): boolean {
  const value = payload.scope;
  if (typeof value === 'string') return value.split(/\s+/).includes(scope);
  return Array.isArray(value) && value.includes(scope);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Verifies short-lived Cloud-minted diagnostics tokens the way `klex-machine`
 * verifies Cloud MCP tokens: a jose remote JWKS at
 * `<cloud>/api/auth/jwks`, issuer `<cloud>/api/auth`, and the audience
 * `urn:stagewise:agent:<client id>` naming this bot's enrolled OAuth client.
 */
class DiagnosticsTokenVerifierModule implements DiagnosticsTokenVerifier {
  private remoteKeys: { url: string; keys: JWTVerifyGetKey } | null = null;

  constructor(private readonly deps: DiagnosticsTokenVerifierDependencies) {}

  async verify(authorization: string | undefined): Promise<DiagnosticsReader> {
    const token = /^bearer\s+(\S+)\s*$/i.exec(authorization ?? '')?.[1];
    if (!token)
      throw new DiagnosticsTokenError(
        'invalid_token',
        'A Cloud-signed bearer token is required',
      );
    const clientId = this.deps.cloud.getEnrollmentState().clientId;
    if (!this.deps.cloud.isCloudEnabled() || !clientId)
      throw new DiagnosticsTokenError(
        'invalid_token',
        'This bot is not enrolled in Klex Cloud',
      );
    const base = this.deps.cloud.getCloudBaseUrl().replace(/\/$/, '');
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(
        token,
        this.keys(`${base}/api/auth/jwks`),
        {
          issuer: `${base}/api/auth`,
          audience: `urn:stagewise:agent:${clientId}`,
          algorithms: ALGORITHMS,
          requiredClaims: ['exp', 'iat', 'sub', 'jti'],
        },
      ));
    } catch (error) {
      if (isKeyFetchFailure(error))
        throw new DiagnosticsTokenError(
          'unavailable',
          'Klex Cloud signing keys are unavailable; retry later',
        );
      throw new DiagnosticsTokenError(
        'invalid_token',
        'The diagnostics token is invalid or expired',
      );
    }
    const { exp, iat } = payload;
    if (
      typeof exp !== 'number' ||
      typeof iat !== 'number' ||
      !Number.isFinite(exp - iat) ||
      exp - iat > MAX_DIAGNOSTICS_TOKEN_LIFETIME_SECONDS
    )
      throw new DiagnosticsTokenError(
        'invalid_token',
        'The diagnostics token lives longer than 15 minutes',
      );
    if (
      payload.platform_admin !== true ||
      !hasScope(payload, DIAGNOSTICS_READ_SCOPE)
    )
      throw new DiagnosticsTokenError(
        'insufficient_scope',
        `Requires a platform-admin token with the ${DIAGNOSTICS_READ_SCOPE} scope`,
      );
    const { sub, jti, reason, email } = payload;
    if (!nonEmptyString(sub) || !nonEmptyString(jti) || !nonEmptyString(reason))
      throw new DiagnosticsTokenError(
        'invalid_token',
        'The diagnostics token lacks sub, jti or reason',
      );
    return {
      adminId: sub,
      adminEmail: nonEmptyString(email) ? email : null,
      reason: reason.trim().slice(0, MAX_REASON_LENGTH),
      tokenId: jti,
    };
  }

  private keys(url: string): JWTVerifyGetKey {
    if (this.deps.keys) return this.deps.keys;
    if (this.remoteKeys?.url !== url)
      this.remoteKeys = { url, keys: createRemoteJWKSet(new URL(url)) };
    return this.remoteKeys.keys;
  }
}

export function createDiagnosticsTokenVerifier(
  deps: DiagnosticsTokenVerifierDependencies,
): DiagnosticsTokenVerifier {
  return new DiagnosticsTokenVerifierModule(deps);
}

/**
 * Network errors, timeouts, non-200 and malformed JWKS responses. jose raises
 * token problems as specific subclasses; a plain `JOSEError` is the JWKS
 * fetch's non-200 response.
 */
function isKeyFetchFailure(error: unknown): boolean {
  if (!(error instanceof errors.JOSEError)) return true;
  return (
    error instanceof errors.JWKSTimeout ||
    error instanceof errors.JWKSInvalid ||
    error.code === errors.JOSEError.code
  );
}
