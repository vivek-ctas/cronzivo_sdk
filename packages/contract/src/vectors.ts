export interface FrozenTokenVector {
  label: string;
  key: string;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
  token: string;
}

export const TEST_KEY_K1 =
  'test-global-key-0123456789abcdef0123456789abcdef';
export const TEST_KEY_K2 =
  'rotated-global-key-fedcba9876543210fedcba9876543210';

/** Frozen vectors copied verbatim from docs/management-token.md. */
export const TOKEN_VECTORS: readonly FrozenTokenVector[] = [
  {
    label: 'vector 1 (K1, production)',
    key: TEST_KEY_K1,
    aud: 'SCANFLOW|PRODUCTION',
    iat: 1700000000,
    exp: 1700000300,
    jti: '11111111-1111-4111-8111-111111111111',
    token:
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJjcm9ueml2byIsImF1ZCI6IlNDQU5GTE9XfFBST0RVQ1RJT04iLCJzdWIiOiJjcm9ueml2by1wYW5lbCIsImlhdCI6MTcwMDAwMDAwMCwiZXhwIjoxNzAwMDAwMzAwLCJqdGkiOiIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEifQ.h6EGsM7COFHXOKYS59cUwqDl37uvdMUJDftcjJPIyKY',
  },
  {
    label: 'vector 2 (K1, staging, 900s)',
    key: TEST_KEY_K1,
    aud: 'SCANFLOW|STAGING',
    iat: 1700000000,
    exp: 1700000900,
    jti: '22222222-2222-4222-8222-222222222222',
    token:
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJjcm9ueml2byIsImF1ZCI6IlNDQU5GTE9XfFNUQUdJTkciLCJzdWIiOiJjcm9ueml2by1wYW5lbCIsImlhdCI6MTcwMDAwMDAwMCwiZXhwIjoxNzAwMDAwOTAwLCJqdGkiOiIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIifQ.ANdhZF4WM59PhZIqk0oakEzSo1k5H0TP-sd7I8aezEM',
  },
  {
    label: 'vector 3 (K1, development)',
    key: TEST_KEY_K1,
    aud: 'DEMO_PRODUCT|DEVELOPMENT',
    iat: 1735689600,
    exp: 1735689900,
    jti: '33333333-3333-4333-8333-333333333333',
    token:
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJjcm9ueml2byIsImF1ZCI6IkRFTU9fUFJPRFVDVHxERVZFTE9QTUVOVCIsInN1YiI6ImNyb256aXZvLXBhbmVsIiwiaWF0IjoxNzM1Njg5NjAwLCJleHAiOjE3MzU2ODk5MDAsImp0aSI6IjMzMzMzMzMzLTMzMzMtNDMzMy04MzMzLTMzMzMzMzMzMzMzMyJ9.aj2N2RBg85EEvFsF_TvFqS26vTxIrDBiwQjZhPjqFeY',
  },
  {
    label: 'vector 4 (K2, secondary acceptance)',
    key: TEST_KEY_K2,
    aud: 'SCANFLOW|PRODUCTION',
    iat: 1700000000,
    exp: 1700000300,
    jti: '44444444-4444-4444-8444-444444444444',
    token:
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJjcm9ueml2byIsImF1ZCI6IlNDQU5GTE9XfFBST0RVQ1RJT04iLCJzdWIiOiJjcm9ueml2by1wYW5lbCIsImlhdCI6MTcwMDAwMDAwMCwiZXhwIjoxNzAwMDAwMzAwLCJqdGkiOiI0NDQ0NDQ0NC00NDQ0LTQ0NDQtODQ0NC00NDQ0NDQ0NDQ0NDQifQ.6y7G8klcmk2Gb03lTnYfXp0BEh9KN56fDCSuFDy2Bmk',
  },
] as const;

