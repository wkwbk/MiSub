import type { Env, StorageAdapter } from '../../types.js';
import { StorageFactory } from '../../storage-adapter.js';
import { STORAGE_KEY_SETTINGS } from '../config.js';
import { timingSafeStringEqual } from '../auth-middleware.js';
import {
  buildOtpAuthUri,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  verifyAndConsumeRecoveryCode,
  verifyTotpCode,
} from '../totp.js';
import { AdminPasswordMissingError, createErrorResponse, createJsonResponse, getAdminPassword, JSON_BODY_LIMITS, readJsonWithLimit } from '../utils.js';

export interface TwoFactorStoredConfig {
  enabled: boolean;
  secret: string;
  pendingSecret?: string;
  recoveryCodeHashes?: string[];
  enabledAt?: string | null;
}

export interface TwoFactorPublicStatus {
  enabled: boolean;
  enabledAt: string | null;
  recoveryCodesRemaining: number;
  disabledByEnv: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isTwoFactorDisabledByEnv(env: Env | Record<string, unknown> | null | undefined): boolean {
  return String(env?.DISABLE_LOGIN_2FA || '')
    .trim()
    .toLowerCase() === 'true';
}

export function normalizeTwoFactorConfig(raw: unknown): TwoFactorStoredConfig {
  const obj = isRecord(raw) ? raw : {};
  return {
    enabled: Boolean(obj.enabled) && typeof obj.secret === 'string' && obj.secret.trim().length > 0,
    secret: typeof obj.secret === 'string' ? obj.secret.trim() : '',
    pendingSecret: typeof obj.pendingSecret === 'string' ? obj.pendingSecret.trim() : '',
    recoveryCodeHashes: Array.isArray(obj.recoveryCodeHashes)
      ? obj.recoveryCodeHashes.filter((h): h is string => typeof h === 'string' && h.length > 0)
      : [],
    enabledAt: typeof obj.enabledAt === 'string' ? obj.enabledAt : null,
  };
}

export function redactTwoFactorStatus(
  raw: unknown,
  env: Env | Record<string, unknown> | null | undefined,
): TwoFactorPublicStatus {
  const cfg = normalizeTwoFactorConfig(raw);
  return {
    enabled: cfg.enabled,
    enabledAt: cfg.enabledAt ?? null,
    recoveryCodesRemaining: cfg.recoveryCodeHashes?.length ?? 0,
    disabledByEnv: isTwoFactorDisabledByEnv(env),
  };
}

async function loadSettings(env: Env): Promise<{ adapter: StorageAdapter; settings: Record<string, unknown> }> {
  const adapter = StorageFactory.createAdapter(env) as unknown as StorageAdapter;
  if (!adapter || adapter.type === 'noop') {
    throw new Error('存储不可用，无法配置两步验证');
  }
  const raw = await adapter.get<Record<string, unknown>>(STORAGE_KEY_SETTINGS, 'json', { fresh: true });
  return {
    adapter,
    settings: isRecord(raw) ? raw : {},
  };
}

export async function handleTwoFactorStatus(env: Env): Promise<Response> {
  try {
    const adapter = StorageFactory.createAdapter(env) as unknown as StorageAdapter;
    const raw =
      adapter && adapter.type !== 'noop'
        ? await adapter.get<Record<string, unknown>>(STORAGE_KEY_SETTINGS, 'json', { fresh: true }).catch(() => null)
        : null;
    const settings = isRecord(raw) ? raw : {};
    return createJsonResponse({
      success: true,
      ...redactTwoFactorStatus(settings.twoFactor, env),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return createErrorResponse(msg, 500);
  }
}

export async function handleTwoFactorSetup(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return createErrorResponse('Method Not Allowed', 405);
  }
  try {
    const { adapter, settings } = await loadSettings(env);
    const current = normalizeTwoFactorConfig(settings.twoFactor);
    const pendingSecret = generateTotpSecret(20);

    await adapter.put(STORAGE_KEY_SETTINGS, {
      ...settings,
      twoFactor: {
        ...current,
        pendingSecret,
      },
    });

    const issuer = 'MiSub';
    const account = 'admin';
    return createJsonResponse({
      success: true,
      secret: pendingSecret,
      otpauthUri: buildOtpAuthUri(pendingSecret, issuer, account),
      issuer,
      account,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return createErrorResponse(msg, 500);
  }
}

export async function handleTwoFactorEnable(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return createErrorResponse('Method Not Allowed', 405);
  }
  let body: Record<string, unknown> = {};
  try {
    const raw = await readJsonWithLimit(request, JSON_BODY_LIMITS.auth);
    body = isRecord(raw) ? raw : {};
  } catch {
    return createErrorResponse('请求格式无效', 400);
  }

  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!code) {
    return createErrorResponse('请输入 6 位动态验证码', 400);
  }

  try {
    const { adapter, settings } = await loadSettings(env);
    const current = normalizeTwoFactorConfig(settings.twoFactor);
    if (!current.pendingSecret) {
      return createErrorResponse('请先点击开启两步验证生成密钥后再验证', 400);
    }

    const ok = await verifyTotpCode(current.pendingSecret, code);
    if (!ok) {
      return createErrorResponse('动态验证码无效或已过期，请核对手机时间后重试', 400);
    }

    const recoveryCodes = generateRecoveryCodes(8);
    const recoveryCodeHashes = await Promise.all(recoveryCodes.map((c) => hashRecoveryCode(c)));
    const enabledAt = new Date().toISOString();

    await adapter.put(STORAGE_KEY_SETTINGS, {
      ...settings,
      twoFactor: {
        enabled: true,
        secret: current.pendingSecret,
        pendingSecret: '',
        recoveryCodeHashes,
        enabledAt,
      } satisfies TwoFactorStoredConfig,
    });

    return createJsonResponse({
      success: true,
      enabled: true,
      enabledAt,
      recoveryCodes,
      recoveryCodesRemaining: recoveryCodes.length,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return createErrorResponse(msg, 500);
  }
}

export async function handleTwoFactorDisable(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return createErrorResponse('Method Not Allowed', 405);
  }
  let body: Record<string, unknown> = {};
  try {
    const raw = await readJsonWithLimit(request, JSON_BODY_LIMITS.auth);
    body = isRecord(raw) ? raw : {};
  } catch {
    return createErrorResponse('请求格式无效', 400);
  }

  const password = typeof body.password === 'string' ? body.password.trim() : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!password) {
    return createErrorResponse('请输入管理员密码以确认关闭两步验证', 400);
  }
  if (!code) {
    return createErrorResponse('请输入当前 6 位动态验证码或备用恢复码', 400);
  }

  try {
    const expectedPassword = String(await getAdminPassword(env)).trim();
    const passwordMatched = await timingSafeStringEqual(password, expectedPassword);
    if (!passwordMatched) {
      return createErrorResponse('管理员密码错误', 401);
    }

    const { adapter, settings } = await loadSettings(env);
    const current = normalizeTwoFactorConfig(settings.twoFactor);
    if (!current.enabled || !current.secret) {
      return createJsonResponse({
        success: true,
        enabled: false,
        enabledAt: null,
        recoveryCodesRemaining: 0,
      });
    }

    const totpOk = await verifyTotpCode(current.secret, code);
    let recoveryOk = false;
    if (!totpOk) {
      const recRes = await verifyAndConsumeRecoveryCode(current.recoveryCodeHashes, code);
      recoveryOk = recRes.matched;
    }
    if (!totpOk && !recoveryOk) {
      return createErrorResponse('两步验证码或恢复码无效', 400);
    }

    await adapter.put(STORAGE_KEY_SETTINGS, {
      ...settings,
      twoFactor: {
        enabled: false,
        secret: '',
        pendingSecret: '',
        recoveryCodeHashes: [],
        enabledAt: null,
      } satisfies TwoFactorStoredConfig,
    });

    return createJsonResponse({
      success: true,
      enabled: false,
      enabledAt: null,
      recoveryCodesRemaining: 0,
    });
  } catch (error) {
    if (error instanceof AdminPasswordMissingError) {
      return createErrorResponse(error.message, error.status || 503);
    }
    const msg = error instanceof Error ? error.message : String(error);
    return createErrorResponse(msg, 500);
  }
}
