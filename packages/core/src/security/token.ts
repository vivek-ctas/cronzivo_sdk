import crypto from 'node:crypto';
import {
  TOKEN_CLOCK_SKEW_SEC,
  TOKEN_HEADER,
  TOKEN_ISSUER,
  TOKEN_MAX_TTL_SEC,
  TOKEN_SALT,
  TOKEN_SUBJECT,
  type ManagementTokenPayload,
  type TokenFailureReason,
  type TokenVerificationResult,
} from '@cronzivo/contract';

const b64url = (value: Buffer | string): string =>
  Buffer.isBuffer(value)
    ? value.toString('base64url')
    : Buffer.from(value, 'utf8').toString('base64url');

export const buildAudience = (productCode: string, environment: string): string =>
  `${productCode.toUpperCase()}|${environment.toUpperCase()}`;

export const deriveMgmtKey = (globalKey: string, aud: string): Buffer =>
  Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(globalKey, 'utf8'),
      Buffer.from(TOKEN_SALT, 'utf8'),
      Buffer.from(aud, 'utf8'),
      32,
    ),
  );

export interface MintManagementTokenInput {
  globalKey: string;
  aud: string;
  ttlSec?: number;
  nowSec?: number;
  jti?: string;
}

export interface MintedManagementToken {
  token: string;
  payload: string;
  expires_at: number;
}

export const mintManagementToken = (
  input: MintManagementTokenInput,
): MintedManagementToken => {
  const iat = input.nowSec ?? Math.floor(Date.now() / 1000);
  const ttl = input.ttlSec ?? 600;
  const jti = input.jti ?? crypto.randomUUID();
  const payload = JSON.stringify({
    iss: TOKEN_ISSUER,
    aud: input.aud,
    sub: TOKEN_SUBJECT,
    iat,
    exp: iat + ttl,
    jti,
  });
  const headerB64 = b64url(JSON.stringify(TOKEN_HEADER));
  const payloadB64 = b64url(payload);
  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = b64url(
    crypto
      .createHmac('sha256', deriveMgmtKey(input.globalKey, input.aud))
      .update(signingInput)
      .digest(),
  );
  return {
    token: `${signingInput}.${signature}`,
    payload,
    expires_at: iat + ttl,
  };
};

export const mintMgmtToken = (
  globalKey: string,
  aud: string,
  iat: number,
  ttl: number,
  jti: string,
): MintedManagementToken =>
  mintManagementToken({ globalKey, aud, nowSec: iat, ttlSec: ttl, jti });

export interface VerifyManagementTokenInput {
  token: string;
  keys: readonly string[];
  expectedAud: string;
  nowSec?: number;
}

export const verifyManagementToken = (
  input: VerifyManagementTokenInput,
): TokenVerificationResult => {
  const now = input.nowSec ?? Math.floor(Date.now() / 1000);
  const parts = input.token.split('.');
  if (parts.length !== 3 || parts.some((part) => part === '')) {
    return { ok: false, reason: 'format' };
  }

  let header: { alg?: unknown; typ?: unknown };
  try {
    header = JSON.parse(
      Buffer.from(parts[0] as string, 'base64url').toString('utf8'),
    );
  } catch {
    return { ok: false, reason: 'format' };
  }
  if (!header || header.alg !== 'HS256') {
    return { ok: false, reason: 'alg' };
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  let received: Buffer;
  try {
    received = Buffer.from(parts[2] as string, 'base64url');
  } catch {
    return { ok: false, reason: 'format' };
  }

  let signatureOk = false;
  for (const key of input.keys) {
    if (!key) continue;
    const expected = crypto
      .createHmac('sha256', deriveMgmtKey(key, input.expectedAud))
      .update(signingInput)
      .digest();
    if (
      expected.length === received.length &&
      crypto.timingSafeEqual(expected, received)
    ) {
      signatureOk = true;
      break;
    }
  }
  if (!signatureOk) return { ok: false, reason: 'signature' };

  let payload: ManagementTokenPayload;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(parts[1] as string, 'base64url').toString('utf8'),
    );
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, reason: 'format' };
    }
    payload = parsed as ManagementTokenPayload;
  } catch {
    return { ok: false, reason: 'format' };
  }

  if (payload.iss !== TOKEN_ISSUER) return { ok: false, reason: 'issuer' };
  if (payload.aud !== input.expectedAud) return { ok: false, reason: 'audience' };
  if (
    typeof payload.sub !== 'string' ||
    payload.sub.length === 0 ||
    typeof payload.jti !== 'string' ||
    payload.jti.length === 0 ||
    !Number.isInteger(payload.iat) ||
    !Number.isInteger(payload.exp)
  ) {
    return { ok: false, reason: 'claims' };
  }
  if (payload.exp + TOKEN_CLOCK_SKEW_SEC <= now) {
    return { ok: false, reason: 'expired' };
  }
  if (payload.iat > now + TOKEN_CLOCK_SKEW_SEC) {
    return { ok: false, reason: 'iat_future' };
  }
  if (payload.exp - payload.iat > TOKEN_MAX_TTL_SEC) {
    return { ok: false, reason: 'ttl' };
  }
  return { ok: true, payload };
};

export interface VerifyBearerInput {
  authorization: string | string[] | undefined;
  keys: readonly string[];
  expectedAud: string;
  nowSec?: number;
}

export const verifyBearerToken = (
  input: VerifyBearerInput,
): TokenVerificationResult => {
  const raw = Array.isArray(input.authorization)
    ? input.authorization[0]
    : input.authorization;
  if (!raw || !raw.startsWith('Bearer ')) {
    return { ok: false, reason: 'format' };
  }
  const token = raw.slice('Bearer '.length).trim();
  if (!token) return { ok: false, reason: 'format' };
  return verifyManagementToken({
    token,
    keys: input.keys,
    expectedAud: input.expectedAud,
    nowSec: input.nowSec,
  });
};

export const isTokenFailureReason = (
  value: unknown,
): value is TokenFailureReason =>
  value === 'format' ||
  value === 'alg' ||
  value === 'signature' ||
  value === 'audience' ||
  value === 'issuer' ||
  value === 'claims' ||
  value === 'expired' ||
  value === 'iat_future' ||
  value === 'ttl';
