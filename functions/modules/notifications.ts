/**
 * 通知功能模块
 * 处理业务层逻辑：订阅到期和流量预警，Cron 任务报告。
 * 核心发送逻辑已抽离至 functions/services/notification-service.js
 */

import type { MisubItem, SubscriptionUserInfo } from '@misub/core/types.js';
import { formatBytes, getProcessedUserAgent } from '@misub/core/utils/format-utils.js';
import { tryDecodeBase64Utf8 } from '@misub/core/utils/base64.js';
import { isAutoUpdateEnabled } from '@misub/core/domain/auto-update.js';
import { isRemoteSubscriptionItem } from '@misub/core/utils/url-validators.js';
import { buildSubscriptionRequestHeaders, sanitizeCustomUserAgent } from '@misub/core/utils/custom-headers.js';
import { parseNodeList } from '@misub/core/node/node-parser.js';
import { NODE_PROTOCOL_REGEX } from '@misub/core/protocols/constants.js';
import type { Env, StorageAdapter } from '../types.js';
import { isTokenRotationDue, rotateSubscriptionToken } from './handlers/rotate-token.js';
import { DEFAULT_SETTINGS, STORAGE_KEY_SETTINGS, SYSTEM_CONSTANTS } from './config.js';
import {
  createErrorResponse,
  createJsonResponse,
  createTimeoutFetch,
  JSON_BODY_LIMITS,
  readJsonWithLimit,
} from './utils.js';
import { assertPublicNetworkUrl } from './security-utils.js';
import { createConcurrencyLimiter } from '../services/fetch-utils.js';
import { isSuspiciousNodeCountDrop } from '../services/node-cache-service.js';
import { isRealProxyNode, parseSubscriptionUserInfoHeader } from '../services/subscription/airport-metadata.js';
import { buildFetchProxyUrl } from '../utils/fetch-proxy-utils.js';
// 导入核心通知服务及工具
import { debugTgNotification, sendTgNotification, tgEscape } from '../services/notification-service.js';
export { sendEnhancedTgNotification, sendTgNotification, tgEscape } from '../services/notification-service.js';

export interface NotificationSettings {
  botToken?: string;
  chatId?: string;
  notifyThresholdDays?: number;
  notifyThresholdPercent?: number;
  tokenAutoRotate?: {
    enabled?: boolean;
    intervalDays?: number;
    lastRotatedAt?: string | null;
  };
  [key: string]: unknown;
}

export type NotifiableSubscription = MisubItem & {
  userInfo?: SubscriptionUserInfo | null;
  lastNotifiedExpire?: number;
  lastNotifiedTraffic?: number;
  nodeCount?: number;
  lastUpdate?: string | null;
  customUserAgent?: string;
  customHeaders?: Record<string, string>;
  fetchProxy?: string;
  plusAsSpace?: boolean;
  enableNodeCache?: boolean;
  nodeCountChange?: {
    previous: number;
    current: number;
    diff: number;
    timestamp: number;
  };
};

interface CronSubProcessResult {
  name: string;
  success: boolean;
  traffic?: boolean;
  nodes?: boolean;
  error?: string;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getErrorStatus(error: unknown): number | undefined {
  if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  return undefined;
}

/**
 * 测试 Telegram 通知
 */
export async function handleTestNotificationRequest(
  request: Request,
  env: Env | Record<string, unknown> | null = null,
): Promise<Response> {
  if (request.method !== 'POST') {
    return createErrorResponse('Method Not Allowed', 405);
  }

  try {
    const rawBody = await readJsonWithLimit(request, JSON_BODY_LIMITS.small);
    const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};
    let botToken = String(body.botToken || '').trim();
    let chatId = String(body.chatId || '').trim();

    if ((!botToken || !chatId) && env) {
      try {
        const { StorageFactory } = await import('../storage-adapter.js');
        const storageAdapter = StorageFactory.createAdapter(env);
        if (storageAdapter && storageAdapter.type !== 'noop') {
          const savedSettings = (await storageAdapter.get<NotificationSettings>(STORAGE_KEY_SETTINGS)) || {};
          if (!botToken) botToken = String(savedSettings.botToken || '').trim();
          if (!chatId) chatId = String(savedSettings.chatId || '').trim();
        }
      } catch {}
    }

    const settings = { botToken, chatId };

    const result = await debugTgNotification(
      settings,
      '🔔 <b>通知测试</b> 🔔\n\n这是来自 MiSub 的测试消息，用于验证您的配置是否正确。',
    );

    if (result.success) {
      return createJsonResponse({ success: true, detail: result.response });
    }
    return createJsonResponse({ success: false, error: result.error, detail: result.response }, 400);
  } catch (e) {
    return createErrorResponse(getErrorMessage(e), getErrorStatus(e) || 500);
  }
}

async function loadSubscriptionsForCron(storageAdapter: StorageAdapter): Promise<MisubItem[]> {
  if (typeof storageAdapter.getRemoteSubscriptions === 'function') {
    const subscriptions = await storageAdapter.getRemoteSubscriptions();
    if (Array.isArray(subscriptions)) {
      return subscriptions;
    }
  }
  const subscriptions = await storageAdapter.getAllSubscriptions();
  return Array.isArray(subscriptions) ? subscriptions : [];
}

async function persistSubscriptionsForCron(
  storageAdapter: StorageAdapter,
  subscriptions: MisubItem[],
): Promise<void> {
  await storageAdapter.putAllSubscriptions(subscriptions);
}

/**
 * 检查并发送订阅到期和流量预警通知
 */
export async function checkAndNotify(
  sub: NotifiableSubscription | null | undefined,
  settings: NotificationSettings,
  _env?: Env | Record<string, unknown> | null,
): Promise<void> {
  if (!sub?.enabled || !sub.userInfo) return;

  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  const now = Date.now();

  // 1. 检查订阅到期
  if (sub.userInfo.expire) {
    const expiryDate = new Date(sub.userInfo.expire * 1000);
    const daysRemaining = Math.ceil((expiryDate.getTime() - now) / ONE_DAY_MS);

    if (daysRemaining <= (settings.notifyThresholdDays || 7)) {
      if (!sub.lastNotifiedExpire || now - sub.lastNotifiedExpire > ONE_DAY_MS) {
        const message = `🗓️ <b>订阅临期提醒</b> 🗓️

<b>订阅名称:</b> <code>${tgEscape(sub.name || '未命名')}</code>
<b>状态:</b> <code>${tgEscape(daysRemaining < 0 ? '已过期' : `仅剩 ${daysRemaining} 天到期`)}</code>
<b>到期日期:</b> <code>${expiryDate.toLocaleDateString('zh-CN')}</code>`;

        const sent = await sendTgNotification(settings, message);
        if (sent) {
          sub.lastNotifiedExpire = now;
        }
      }
    }
  }

  // 2. 检查流量使用
  const { upload = 0, download = 0, total = 0 } = sub.userInfo;
  if (total > 0) {
    const used = upload + download;
    const usagePercent = Math.round((used / total) * 100);

    if (usagePercent >= (settings.notifyThresholdPercent || 90)) {
      if (!sub.lastNotifiedTraffic || now - sub.lastNotifiedTraffic > ONE_DAY_MS) {
        const message = `📈 <b>流量预警提醒</b> 📈

<b>订阅名称:</b> <code>${tgEscape(sub.name || '未命名')}</code>
<b>状态:</b> <code>已使用 ${usagePercent}%</code>
<b>详情:</b> <code>${tgEscape(formatBytes(used))} / ${tgEscape(formatBytes(total))}</code>`;

        const sent = await sendTgNotification(settings, message);
        if (sent) {
          sub.lastNotifiedTraffic = now;
        }
      }
    }
  }
}

/**
 * 处理定时任务的通知更新（并行处理版本）
 */
export async function handleCronTrigger(env: Env | Record<string, unknown> | null | undefined): Promise<Response> {
  const resolvedEnv: Env = env ?? {};
  const { StorageFactory } = await import('../storage-adapter.js');

  const storageAdapter = StorageFactory.createAdapter(resolvedEnv);
  const originalSubs = await loadSubscriptionsForCron(storageAdapter);
  const allSubs = JSON.parse(JSON.stringify(originalSubs)) as NotifiableSubscription[];
  const settings = ((await storageAdapter.get<NotificationSettings>(STORAGE_KEY_SETTINGS)) ||
    DEFAULT_SETTINGS) as NotificationSettings;

  let tokenRotationResult: unknown = null;
  if (settings?.tokenAutoRotate?.enabled === true && isTokenRotationDue(settings)) {
    tokenRotationResult = await rotateSubscriptionToken(resolvedEnv, {
      force: false,
      source: 'cron-trigger',
    }).catch((err: unknown) => {
      const errorMessage = getErrorMessage(err);
      console.warn('[Cron] Token auto-rotation failed:', errorMessage);
      return { rotated: false, error: errorMessage || 'Rotation failed' };
    });
  }

  const httpSubscriptions = allSubs.filter(
    (sub) => isRemoteSubscriptionItem(sub) && sub.enabled && isAutoUpdateEnabled(sub),
  );

  console.info(`[Cron] Starting parallel update for ${httpSubscriptions.length} subscriptions`);

  if (httpSubscriptions.length === 0) {
    return new Response(
      JSON.stringify({
        success: true,
        message: 'No auto-updatable subscriptions found.',
        ...(tokenRotationResult ? { tokenRotation: tokenRotationResult } : {}),
        summary: {
          total: 0,
          updated: 0,
          failed: 0,
          changes: false,
          failed_subscriptions: [],
        },
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      },
    );
  }

  const startTime = Date.now();

  const CONCURRENCY = 3;
  const TIMEOUT = 15000;

  let changesMade = false;
  let updatedCount = 0;
  let failedCount = 0;
  const failedSubscriptions: Array<{ name: string; error: string }> = [];

  async function processSubscription(sub: NotifiableSubscription): Promise<CronSubProcessResult> {
    try {
      assertPublicNetworkUrl(sub.url);
      const customUa = sanitizeCustomUserAgent(sub.customUserAgent);
      const effectiveNodeUa = customUa || getProcessedUserAgent(SYSTEM_CONSTANTS.FETCHER_USER_AGENT, sub.url);
      const trafficUa = customUa || 'clash-verge/v2.4.3';
      const hasFetchProxy = typeof sub.fetchProxy === 'string' && Boolean(sub.fetchProxy.trim());
      const nodeRequestUrl = assertPublicNetworkUrl(
        hasFetchProxy ? buildFetchProxyUrl(sub.fetchProxy!, sub.url, effectiveNodeUa) : sub.url,
      ).toString();
      const trafficRequestUrl = assertPublicNetworkUrl(
        hasFetchProxy ? buildFetchProxyUrl(sub.fetchProxy!, sub.url, trafficUa) : sub.url,
      ).toString();

      const fetchWithTimeout = (url: string, options: RequestInit): Promise<Response> =>
        createTimeoutFetch(url, options, TIMEOUT).catch((err: unknown) => {
          if (err instanceof Error && err.name === 'AbortError') {
            throw new Error('Timeout');
          }
          throw err;
        });

      const [trafficResult, nodeCountResult] = await Promise.allSettled([
        fetchWithTimeout(trafficRequestUrl, {
          headers: buildSubscriptionRequestHeaders(trafficUa, sub.customHeaders),
          redirect: 'follow',
          cf: { insecureSkipVerify: true },
        }),
        fetchWithTimeout(nodeRequestUrl, {
          headers: buildSubscriptionRequestHeaders(effectiveNodeUa, sub.customHeaders),
          redirect: 'follow',
          cf: { insecureSkipVerify: true },
        }),
      ]);

      let hasTrafficUpdate = false;
      let hasNodeCountUpdate = false;

      if (trafficResult.status === 'fulfilled') {
        try {
          if (trafficResult.value.ok) {
            const info = parseSubscriptionUserInfoHeader(trafficResult.value.headers.get('subscription-userinfo'));
            if (info) {
              const originalSub = allSubs.find((s) => s.id === sub.id);
              if (originalSub) {
                originalSub.userInfo = info;
                await checkAndNotify(originalSub, settings, env);
              }
              hasTrafficUpdate = true;
            }
          }
        } finally {
          await trafficResult.value.body?.cancel?.().catch(() => {});
        }
      }

      if (nodeCountResult.status === 'fulfilled') {
        if (nodeCountResult.value.ok) {
          const text = await nodeCountResult.value.text();
          let parsedNodes: ReturnType<typeof parseNodeList> = [];
          try {
            parsedNodes = parseNodeList(text, { plusAsSpace: Boolean(sub.plusAsSpace) });
          } catch {
            parsedNodes = [];
          }

          let newCount = parsedNodes.filter((node) => isRealProxyNode(node.url)).length;
          if (parsedNodes.length === 0) {
            const decoded = tryDecodeBase64Utf8(text, 1);
            newCount = decoded
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => NODE_PROTOCOL_REGEX.test(line) && isRealProxyNode(line)).length;
          }

          if (newCount > 0) {
            const originalSub = allSubs.find((s) => s.id === sub.id);
            if (originalSub) {
              const previousCount = Number(originalSub.nodeCount) || 0;
              const shouldPreserveCached =
                originalSub.enableNodeCache === true &&
                previousCount > 0 &&
                isSuspiciousNodeCountDrop(previousCount, newCount);
              if (!shouldPreserveCached) {
                originalSub.nodeCount = newCount;

                if (previousCount > 0) {
                  const diff = newCount - previousCount;
                  const changePercent = Math.abs(diff) / previousCount;
                  const significantChange = Math.abs(diff) >= 10 || changePercent >= 0.2;

                  if (significantChange) {
                    originalSub.nodeCountChange = {
                      previous: previousCount,
                      current: newCount,
                      diff: diff,
                      timestamp: Date.now(),
                    };
                  }
                }
              }
            }
            hasNodeCountUpdate = true;
          }
        } else {
          await nodeCountResult.value.body?.cancel?.().catch(() => {});
        }
      }

      if (hasTrafficUpdate || hasNodeCountUpdate) {
        const originalSub = allSubs.find((s) => s.id === sub.id);
        if (originalSub) {
          originalSub.lastUpdate = new Date().toISOString();
        }
      }

      return {
        name: sub.name,
        success: hasTrafficUpdate || hasNodeCountUpdate,
        traffic: hasTrafficUpdate,
        nodes: hasNodeCountUpdate,
      };
    } catch (e) {
      return {
        name: sub.name,
        success: false,
        error: getErrorMessage(e),
      };
    }
  }

  const limiter = createConcurrencyLimiter(CONCURRENCY);
  const results = await Promise.all(httpSubscriptions.map((sub) => limiter(() => processSubscription(sub))));

  for (const result of results) {
    if (result.success) {
      updatedCount++;
      changesMade = true;
    } else if (result.error) {
      failedCount++;
      failedSubscriptions.push({ name: result.name, error: result.error });
    }
  }

  const nodeCountChanges: Array<{ name: string; previous: number; current: number; diff: number }> = [];
  for (const sub of allSubs) {
    if (sub.nodeCountChange) {
      nodeCountChanges.push({
        name: sub.name,
        previous: sub.nodeCountChange.previous,
        current: sub.nodeCountChange.current,
        diff: sub.nodeCountChange.diff,
      });
      delete sub.nodeCountChange;
    }
  }

  if (changesMade) {
    await persistSubscriptionsForCron(storageAdapter, allSubs);
  }

  const duration = Date.now() - startTime;
  const summary = {
    success: true,
    ...(tokenRotationResult ? { tokenRotation: tokenRotationResult } : {}),
    summary: {
      total: httpSubscriptions.length,
      updated: updatedCount,
      failed: failedCount,
      changes: changesMade,
      duration: `${duration}ms`,
      failed_subscriptions: failedSubscriptions,
    },
  };

  console.info(`[Cron] Completed in ${duration}ms:`, summary.summary);

  // 发送节点变化通知
  if (nodeCountChanges.length > 0 && settings.botToken && settings.chatId) {
    let nodeChangeMessage = `📉 <b>节点数量变化提醒</b>\n\n`;
    nodeChangeMessage += `检测到 ${nodeCountChanges.length} 个订阅的节点数量发生显著变化：\n\n`;

    nodeCountChanges.slice(0, 10).forEach((change) => {
      const changeType = change.diff > 0 ? '增加' : '减少';
      const emoji = change.diff > 0 ? '📈' : '📉';
      nodeChangeMessage += `${emoji} <b>${tgEscape(change.name)}</b>\n`;
      nodeChangeMessage += `  ${tgEscape(changeType)} ${Math.abs(change.diff)} 个 (<code>${change.previous}</code> → <code>${change.current}</code>)\n`;
    });

    if (nodeCountChanges.length > 10) {
      nodeChangeMessage += `\n... 还有 ${nodeCountChanges.length - 10} 个订阅有变化`;
    }

    await sendTgNotification(settings, nodeChangeMessage);
  }

  // 发送更新摘要
  if (settings.botToken && settings.chatId) {
    let updateMessage = `🔄 <b>订阅自动更新完成</b>\n\n`;
    updateMessage += `📊 <b>统计信息</b>\n`;
    updateMessage += `• 总订阅数: <code>${httpSubscriptions.length}</code> 个\n`;
    updateMessage += `• 成功更新: <code>${updatedCount}</code> 个\n`;

    if (failedCount > 0) {
      updateMessage += `• 更新失败: <code>${failedCount}</code> 个\n`;
    }

    if (nodeCountChanges.length > 0) {
      updateMessage += `• 节点变化: <code>${nodeCountChanges.length}</code> 个订阅\n`;
    }

    updateMessage += `\n⏱️ 耗时: <code>${duration}ms</code>\n`;

    if (failedSubscriptions.length > 0) {
      updateMessage += `\n❌ <b>失败详情:</b>\n`;
      failedSubscriptions.slice(0, 5).forEach((f) => {
        const errorShort = f.error.length > 30 ? f.error.substring(0, 30) + '...' : f.error;
        updateMessage += `• ${tgEscape(f.name)}: <code>${tgEscape(errorShort)}</code>\n`;
      });
    }

    await sendTgNotification(settings, updateMessage);
  }

  return new Response(JSON.stringify(summary), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}
