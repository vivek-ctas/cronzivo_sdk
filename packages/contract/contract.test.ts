import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CRONZIVO_ERROR_CODES,
  JOB_ID_PATTERN,
  TEST_KEY_K1,
  TEST_KEY_K2,
  TOKEN_HEADER_B64,
  TOKEN_SALT,
  TOKEN_VECTORS,
  decodeCursor,
  encodeCursor,
  type FrozenTokenVector,
} from './index';
import {
  buildAudience,
  deriveMgmtKey,
  mintManagementToken,
  verifyManagementToken,
  verifyBearerToken,
} from '../core/src/security/token';

const b64url = (value: string | Buffer): string =>
  Buffer.isBuffer(value)
    ? value.toString('base64url')
    : Buffer.from(value, 'utf8').toString('base64url');

const sign = (aud: string, key: string, header: unknown, payload: unknown) => {
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(
    JSON.stringify(payload),
  )}`;
  const signature = b64url(
    crypto
      .createHmac('sha256', deriveMgmtKey(key, aud))
      .update(signingInput)
      .digest(),
  );
  return `${signingInput}.${signature}`;
};

const vectorPayload = (vector: FrozenTokenVector) => ({
  iss: 'cronzivo',
  aud: vector.aud,
  sub: 'cronzivo-panel',
  iat: vector.iat,
  exp: vector.exp,
  jti: vector.jti,
});

describe('management token contract', () => {
  it('publishes frozen header, salt and error codes', () => {
    expect(TOKEN_HEADER_B64).toBe('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(TOKEN_SALT).toBe('cronzivo-mgmt-token-v1');
    expect(CRONZIVO_ERROR_CODES).toContain('CONFIRMATION_REQUIRED');
    expect(CRONZIVO_ERROR_CODES).toContain('SCHEDULER_APPLY_FAILED');
    expect(JOB_ID_PATTERN.test('subscription_expiry')).toBe(true);
    expect(JOB_ID_PATTERN.test('ab')).toBe(false);
    expect(JOB_ID_PATTERN.test('Bad-Id')).toBe(false);
  });

  it('derives the audience exactly as the panel does', () => {
    expect(buildAudience('scanflow', 'production')).toBe(
      'SCANFLOW|PRODUCTION',
    );
  });

  it.each(TOKEN_VECTORS)('mints frozen $label', (vector) => {
    const minted = mintManagementToken({
      globalKey: vector.key,
      aud: vector.aud,
      nowSec: vector.iat,
      ttlSec: vector.exp - vector.iat,
      jti: vector.jti,
    });
    expect(minted.token).toBe(vector.token);
    expect(minted.expires_at).toBe(vector.exp);
  });

  it.each(TOKEN_VECTORS)('verifies frozen $label', (vector) => {
    const result = verifyManagementToken({
      token: vector.token,
      keys: [vector.key],
      expectedAud: vector.aud,
      nowSec: vector.iat,
    });
    expect(result).toEqual({
      ok: true,
      payload: vectorPayload(vector),
    });
  });

  it('enforces expiry with a 60 second negative skew', () => {
    const vector = TOKEN_VECTORS[0]!;
    expect(
      verifyManagementToken({
        token: vector.token,
        keys: [vector.key],
        expectedAud: vector.aud,
        nowSec: vector.exp - 60,
      }).ok,
    ).toBe(true);
    expect(
      verifyManagementToken({
        token: vector.token,
        keys: [vector.key],
        expectedAud: vector.aud,
        nowSec: vector.exp + 60,
      }),
    ).toEqual({ ok: false, reason: 'expired' });
  });

  it('rejects a token signed for another audience', () => {
    const vector = TOKEN_VECTORS[0]!;
    expect(
      verifyManagementToken({
        token: vector.token,
        keys: [vector.key],
        expectedAud: 'SCANFLOW|STAGING',
        nowSec: vector.iat,
      }),
    ).toEqual({ ok: false, reason: 'signature' });
  });

  it('accepts secondary key slots and rejects unknown keys', () => {
    const vector = TOKEN_VECTORS[3]!;
    expect(
      verifyManagementToken({
        token: vector.token,
        keys: [TEST_KEY_K1],
        expectedAud: vector.aud,
        nowSec: vector.iat,
      }),
    ).toEqual({ ok: false, reason: 'signature' });
    expect(
      verifyManagementToken({
        token: vector.token,
        keys: [TEST_KEY_K1, TEST_KEY_K2],
        expectedAud: vector.aud,
        nowSec: vector.iat,
      }).ok,
    ).toBe(true);
  });

  it('rejects tampered signatures', () => {
    const vector = TOKEN_VECTORS[0]!;
    const tampered = `${vector.token.slice(0, -4)}AAAA`;
    expect(
      verifyManagementToken({
        token: tampered,
        keys: [vector.key],
        expectedAud: vector.aud,
        nowSec: vector.iat,
      }),
    ).toEqual({ ok: false, reason: 'signature' });
  });

  it('rejects iat in the future and TTL beyond 900 seconds', () => {
    const fresh = mintManagementToken({
      globalKey: TEST_KEY_K1,
      aud: 'SCANFLOW|PRODUCTION',
      nowSec: 1_700_000_120,
      ttlSec: 300,
    });
    expect(
      verifyManagementToken({
        token: fresh.token,
        keys: [TEST_KEY_K1],
        expectedAud: 'SCANFLOW|PRODUCTION',
        nowSec: 1_700_000_000,
      }),
    ).toEqual({ ok: false, reason: 'iat_future' });

    const long = mintManagementToken({
      globalKey: TEST_KEY_K1,
      aud: 'SCANFLOW|PRODUCTION',
      nowSec: 1_700_000_000,
      ttlSec: 1800,
    });
    expect(
      verifyManagementToken({
        token: long.token,
        keys: [TEST_KEY_K1],
        expectedAud: 'SCANFLOW|PRODUCTION',
        nowSec: 1_700_000_000,
      }),
    ).toEqual({ ok: false, reason: 'ttl' });
  });

  it('rejects alg none and malformed tokens', () => {
    const none = sign(
      'SCANFLOW|PRODUCTION',
      TEST_KEY_K1,
      { alg: 'none', typ: 'JWT' },
      vectorPayload(TOKEN_VECTORS[0]!),
    );
    expect(
      verifyManagementToken({
        token: none,
        keys: [TEST_KEY_K1],
        expectedAud: 'SCANFLOW|PRODUCTION',
        nowSec: 1_700_000_000,
      }),
    ).toEqual({ ok: false, reason: 'alg' });
    expect(
      verifyManagementToken({
        token: 'not-a-jwt',
        keys: [TEST_KEY_K1],
        expectedAud: 'SCANFLOW|PRODUCTION',
      }),
    ).toEqual({ ok: false, reason: 'format' });
  });

  it('checks the audience after a valid signature', () => {
    const payload = {
      ...vectorPayload(TOKEN_VECTORS[0]!),
      aud: 'OTHER|PRODUCTION',
    };
    const token = sign(
      'SCANFLOW|PRODUCTION',
      TEST_KEY_K1,
      { alg: 'HS256', typ: 'JWT' },
      payload,
    );
    expect(
      verifyManagementToken({
        token,
        keys: [TEST_KEY_K1],
        expectedAud: 'SCANFLOW|PRODUCTION',
        nowSec: 1_700_000_000,
      }),
    ).toEqual({ ok: false, reason: 'audience' });
  });

  it('parses bearer headers and reports format failures', () => {
    const vector = TOKEN_VECTORS[0]!;
    expect(
      verifyBearerToken({
        authorization: `Bearer ${vector.token}`,
        keys: [TEST_KEY_K1],
        expectedAud: vector.aud,
        nowSec: vector.iat,
      }).ok,
    ).toBe(true);
    expect(
      verifyBearerToken({
        authorization: 'Basic abc',
        keys: [TEST_KEY_K1],
        expectedAud: vector.aud,
      }),
    ).toEqual({ ok: false, reason: 'format' });
  });

  it('round-trips opaque pagination cursors', () => {
    expect(decodeCursor(encodeCursor([123, 'abc']))).toEqual(['123', 'abc']);
    expect(() => decodeCursor('%%%')).toThrow('invalid cursor');
  });
});
