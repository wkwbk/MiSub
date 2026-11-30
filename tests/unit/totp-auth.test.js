import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleApiRequest } from '../../functions/modules/api-router.js';
import {
  generateRecoveryCodes,
  generateTotpCode,
  generateTotpSecret,
  verifyAndConsumeRecoveryCode,
  verifyTotpCode,
} from '../../functions/modules/totp.js';
import { clearSettingsCache } from '../../functions/storage-adapter.js';
import { createMemoryD1 } from '../helpers/memory-d1.js';

function createEnv(extraSettings = {}, extraEnv = {}) {
  return {
    MISUB_DB: createMemoryD1({
      main: {
        storageType: 'd1',
        myToken: 'sub-token-1',
        fileName: 'MiSub',
        ...extraSettings,
      },
      subscriptions: [],
      profiles: [],
      rule_templates: [],
      nodes: [],
    }),
    COOKIE_SECRET: 'test-cookie-signing-key-123456',
    ADMIN_PASSWORD: 'admin-pass-word',
    ...extraEnv,
  };
}

function makeReq(url, { method = 'GET', cookie = '', body } = {}) {
  const rawBody = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const createClone = () => makeReq(url, { method, cookie, body });
  return {
    url,
    method,
    headers,
    async text() {
      return rawBody;
    },
    async json() {
      return rawBody ? JSON.parse(rawBody) : {};
    },
    clone: createClone,
  };
}

function extractSessionCookie(response) {
  const setCookie = response.headers.get('Set-Cookie') || '';
  const match = setCookie.match(/auth_session=([^;]+)/);
  return match ? `auth_session=${match[1]}` : '';
}

async function loginCookie(env, password = 'admin-pass-word', extraBody = {}) {
  const res = await handleApiRequest(
    makeReq('https://example.com/api/login', {
      method: 'POST',
      body: { password, ...extraBody },
    }),
    env,
  );
  const body = await res.json();
  return { res, body, cookie: extractSessionCookie(res) };
}

describe('TOTP core utilities', () => {
  it('generates Base32 secrets and verifies valid/adjacent time steps', async () => {
    const secret = generateTotpSecret(20);
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);

    const nowMs = 1_760_000_000_000;
    const currentCode = await generateTotpCode(secret, nowMs);
    const prevCode = await generateTotpCode(secret, nowMs - 30_000);
    const expiredCode = await generateTotpCode(secret, nowMs - 120_000);

    expect(currentCode).toMatch(/^\d{6}$/);
    expect(await verifyTotpCode(secret, currentCode, { nowMs, window: 1 })).toBe(true);
    expect(await verifyTotpCode(secret, prevCode, { nowMs, window: 1 })).toBe(true);
    expect(await verifyTotpCode(secret, expiredCode, { nowMs, window: 1 })).toBe(false);
    expect(await verifyTotpCode(secret, '00000a', { nowMs, window: 1 })).toBe(false);
  });

  it('generates formatted recovery codes and consumes hashes single-use', async () => {
    const codes = generateRecoveryCodes(8);
    expect(codes).toHaveLength(8);
    expect(codes[0]).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    const { hashRecoveryCode } = await import('../../functions/modules/totp.js');
    const hashes = await Promise.all(codes.map((c) => hashRecoveryCode(c)));

    const firstUse = await verifyAndConsumeRecoveryCode(hashes, codes[0].toLowerCase().replace('-', ''));
    expect(firstUse.matched).toBe(true);
    expect(firstUse.remainingHashes).toHaveLength(7);

    const reuse = await verifyAndConsumeRecoveryCode(firstUse.remainingHashes, codes[0]);
    expect(reuse.matched).toBe(false);
    expect(reuse.remainingHashes).toHaveLength(7);
  });
});

describe('Admin 2FA setup, login challenge & settings protection', () => {
  beforeEach(() => {
    clearSettingsCache();
    vi.restoreAllMocks();
  });

  it('completes 2FA setup -> 2-step login -> recovery login -> disable', async () => {
    const env = createEnv();
    const { cookie } = await loginCookie(env);
    expect(cookie).toContain('auth_session=');

    // 1. Initial status
    const statusRes = await handleApiRequest(makeReq('https://example.com/api/auth/2fa/status', { cookie }), env);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      success: true,
      enabled: false,
      recoveryCodesRemaining: 0,
      disabledByEnv: false,
    });

    // 2. Setup
    const setupRes = await handleApiRequest(
      makeReq('https://example.com/api/auth/2fa/setup', { method: 'POST', cookie }),
      env,
    );
    expect(setupRes.status).toBe(200);
    const setupBody = await setupRes.json();
    expect(setupBody.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setupBody.otpauthUri).toContain('otpauth://totp/');

    // 3. Invalid enable fails
    const badEnable = await handleApiRequest(
      makeReq('https://example.com/api/auth/2fa/enable', {
        method: 'POST',
        cookie,
        body: { code: '999999' },
      }),
      env,
    );
    expect(badEnable.status).toBe(400);

    // 4. Valid enable returns recovery codes
    const code = await generateTotpCode(setupBody.secret);
    const enableRes = await handleApiRequest(
      makeReq('https://example.com/api/auth/2fa/enable', {
        method: 'POST',
        cookie,
        body: { code },
      }),
      env,
    );
    expect(enableRes.status).toBe(200);
    const enableBody = await enableRes.json();
    expect(enableBody.enabled).toBe(true);
    expect(enableBody.recoveryCodes).toHaveLength(8);

    // 5. Settings redacts 2FA secret & ignores external PATCH overwrite of twoFactor
    const getSettingsRes = await handleApiRequest(makeReq('https://example.com/api/settings', { cookie }), env);
    const settingsBody = await getSettingsRes.json();
    expect(settingsBody.twoFactor).toMatchObject({
      enabled: true,
      recoveryCodesRemaining: 8,
    });
    expect(settingsBody.twoFactor.secret).toBeUndefined();
    expect(settingsBody.twoFactor.recoveryCodeHashes).toBeUndefined();

    const patchRes = await handleApiRequest(
      makeReq('https://example.com/api/settings', {
        method: 'POST',
        cookie,
        body: {
          fileName: 'UpdatedName',
          twoFactor: { enabled: false, secret: 'tampered' },
        },
      }),
      env,
    );
    expect(patchRes.status).toBe(200);

    const savedSettings = JSON.parse(env.MISUB_DB.dump().main);
    expect(savedSettings.fileName).toBe('UpdatedName');
    expect(savedSettings.twoFactor.enabled).toBe(true);
    expect(savedSettings.twoFactor.secret).toBe(setupBody.secret);

    // 6. Password-only login returns 401 TOTP_REQUIRED challenge without session cookie
    const step1 = await loginCookie(env, 'admin-pass-word');
    expect(step1.res.status).toBe(401);
    expect(step1.body).toMatchObject({
      success: false,
      requires2FA: true,
      code: 'TOTP_REQUIRED',
    });
    expect(step1.body.preAuthToken).toBeTruthy();
    expect(step1.cookie).toBe('');

    // 7. Complete step 2 with valid TOTP code
    const totpStep2 = await generateTotpCode(setupBody.secret);
    const step2 = await handleApiRequest(
      makeReq('https://example.com/api/login', {
        method: 'POST',
        body: {
          preAuthToken: step1.body.preAuthToken,
          totpCode: totpStep2,
        },
      }),
      env,
    );
    expect(step2.status).toBe(200);
    expect(await step2.json()).toMatchObject({ success: true });
    expect(extractSessionCookie(step2)).toContain('auth_session=');

    // 8. Recovery code login succeeds once and decrements remaining hashes
    const recoveryStep = await handleApiRequest(
      makeReq('https://example.com/api/login', {
        method: 'POST',
        body: {
          preAuthToken: step1.body.preAuthToken,
          totpCode: enableBody.recoveryCodes[0],
        },
      }),
      env,
    );
    expect(recoveryStep.status).toBe(200);
    expect(await recoveryStep.json()).toMatchObject({ success: true });

    const reuseRecovery = await handleApiRequest(
      makeReq('https://example.com/api/login', {
        method: 'POST',
        body: {
          preAuthToken: step1.body.preAuthToken,
          totpCode: enableBody.recoveryCodes[0],
        },
      }),
      env,
    );
    expect(reuseRecovery.status).toBe(401);

    // 9. DISABLE_LOGIN_2FA=true allows password-only login
    const bypassEnv = { ...env, DISABLE_LOGIN_2FA: 'true' };
    const bypassRes = await loginCookie(bypassEnv, 'admin-pass-word');
    expect(bypassRes.res.status).toBe(200);
    expect(bypassRes.body.success).toBe(true);
    expect(bypassRes.cookie).toContain('auth_session=');

    // 10. Disable 2FA
    const disableRes = await handleApiRequest(
      makeReq('https://example.com/api/auth/2fa/disable', {
        method: 'POST',
        cookie,
        body: {
          password: 'admin-pass-word',
          code: await generateTotpCode(setupBody.secret),
        },
      }),
      env,
    );
    expect(disableRes.status).toBe(200);
    expect(await disableRes.json()).toMatchObject({ success: true, enabled: false });
  });
});
