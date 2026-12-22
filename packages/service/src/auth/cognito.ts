// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { OrchProblemError } from '@lotus-orch/shared';

export interface AuthenticatedCaller {
  sub: string;
  email: string;
  emailVerified?: boolean;
  role: 'operator' | 'customer';
}

export interface AuthVerifier {
  authenticateBearer(
    authorizationHeader: string | undefined,
    preVerifiedClaims?: Record<string, unknown>,
  ): Promise<AuthenticatedCaller>;
  verifyWindmillSignature(rawBody: string, signatureHex: string | undefined): boolean;
}

export class CognitoAuthVerifier implements AuthVerifier {
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;
  private readonly issuer: string;

  constructor(
    region: string,
    userPoolId: string,
    private readonly appClientId: string,
    private readonly operatorGroup: string,
    private readonly windmillHmacSecret: string,
  ) {
    this.issuer = `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`;
    this.jwks = createRemoteJWKSet(new URL(`${this.issuer}/.well-known/jwks.json`));
  }

  async authenticateBearer(
    authorizationHeader: string | undefined,
    preVerifiedClaims?: Record<string, unknown>,
  ): Promise<AuthenticatedCaller> {
    let payload: Record<string, unknown>;

    if (preVerifiedClaims && typeof preVerifiedClaims.sub === 'string') {
      payload = preVerifiedClaims;
    } else {
      if (!authorizationHeader || !authorizationHeader.startsWith('Bearer ')) {
        throw new OrchProblemError('not-signed-in', 401, 'A valid sign-in token is required.');
      }
      const token = authorizationHeader.slice('Bearer '.length).trim();
      if (!token) {
        throw new OrchProblemError('not-signed-in', 401, 'A valid sign-in token is required.');
      }
      try {
        const verified = await jwtVerify(token, this.jwks, {
          issuer: this.issuer,
          audience: this.appClientId,
        });
        payload = verified.payload as Record<string, unknown>;
      } catch {
        throw new OrchProblemError(
          'not-signed-in',
          401,
          'The sign-in token is missing or no longer valid.',
        );
      }
    }

    const sub = typeof payload.sub === 'string' ? payload.sub : '';
    if (!sub) {
      throw new OrchProblemError('not-signed-in', 401, 'The sign-in token has no subject.');
    }

    const email = typeof payload.email === 'string' ? payload.email : '';
    const rawGroups = payload['cognito:groups'];
    const groups = Array.isArray(rawGroups)
      ? rawGroups.map(String)
      : typeof rawGroups === 'string'
        ? rawGroups
            .replaceAll('"', '')
            .replace(/^\[|\]$/g, '')
            .split(/[\s,]+/)
            .filter(Boolean)
        : [];

    const role = groups.includes(this.operatorGroup) ? 'operator' : 'customer';
    return {
      sub,
      email,
      role,
      emailVerified: payload.email_verified === true || payload.email_verified === 'true',
    };
  }

  verifyWindmillSignature(rawBody: string, signatureHex: string | undefined): boolean {
    if (!signatureHex || !/^[0-9a-f]{64}$/i.test(signatureHex)) {
      return false;
    }
    const expected = createHmac('sha256', this.windmillHmacSecret).update(rawBody, 'utf8').digest();
    const provided = Buffer.from(signatureHex.toLowerCase(), 'hex');
    if (expected.length !== provided.length) {
      return false;
    }
    return timingSafeEqual(expected, provided);
  }
}
