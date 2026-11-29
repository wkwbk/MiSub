/**
 * 节点处理器模块
 * 处理节点数量统计、批量更新等节点相关API请求
 */

import type { SubscriptionItem, SubscriptionUserInfo } from '@misub/core/types.js';
import { parseNodeList } from '@misub/core/node/node-parser.js';
import { NODE_PROTOCOL_GLOBAL_REGEX } from '@misub/core/protocols/constants.js';
import { tryDecodeBase64Utf8 } from '@misub/core/utils/base64.js';
import { getProcessedUserAgent } from '@misub/core/utils/format-utils.js';
import {
  buildSubscriptionRequestHeaders,
  sanitizeCustomHeaders,
  sanitizeCustomUserAgent,
} from '@misub/core/utils/custom-headers.js';
import { filterAutoUpdateSubscriptions } from '@misub/core/domain/auto-update.js';
import { isRemoteSubscriptionItem } from '@misub/core/utils/url-validators.js';
import type { BatchItemUpdate, Env, StorageAdapter } from '../../types.js';
import { StorageFactory } from '../../storage-adapter.js';
import { createRepositories } from '../../repositories/index.js';
import { DEFAULT_SETTINGS, STORAGE_KEY_SETTINGS } from '../config.js';
import {
  createErrorResponse,
  createJsonResponse,
  createTimeoutFetch,
  JSON_BODY_LIMITS,
  readJsonWithLimit,
} from '../utils.js';
import { assertPublicNetworkUrl } from '../security-utils.js';
import { createConcurrencyLimiter } from '../../services/fetch-utils.js';
import { buildFetchProxyUrl } from '../../utils/fetch-proxy-utils.js';
import { isSuspiciousNodeCountDrop } from '../../services/node-cache-service.js';
import { isRealProxyNode } from '../../services/subscription/airport-metadata.js';

const NODE_COUNT_TIMEOUT_MS = 15000;
const BATCH_UPDATE_CONCURRENCY = 4;

interface NodeCountResult {
  count: number;
  userInfo: SubscriptionUserInfo | Record<string, string | number> | null;
  protected?: boolean;
  lastGoodNodeCount?: number;
}

type ErrorWithStatus = Error & { status?: number };

const SUBSCRIPTION_BODY_ERROR_PATTERNS = [
  /failed to fetch remote profile/i,
  /\bbad request\b/i,
  /\bforbidden\b/i,
  /\bunauthori[sz]ed\b/i,
  /\bnot authorized\b/i,
  /\bsubscription protection\b/i,
  /\bstatus\s*[:=]?\s*(400|401|403|404|429|5\d\d)\b/i,
  /\bhttp\s*(400|401|403|404|429|5\d\d)\b/i,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toHttpError(error: unknown, fallback = 'Unknown Error'): ErrorWithStatus {
  if (error instanceof Error) {
    return error as ErrorWithStatus;
  }
  const message = isRecord(error) && typeof error.message === 'string' ? error.message : String(error || fallback);
  const status = isRecord(error) && typeof error.status === 'number' ? error.status : undefined;
  const wrapped = new Error(message) as ErrorWithStatus;
  if (status !== undefined) wrapped.status = status;
  return wrapped;
}

function summarizeResponseText(text: string): string {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function detectSubscriptionBodyError(text: string): ErrorWithStatus | null {
  const summary = summarizeResponseText(text);
  if (!summary) return null;

  const hasErrorText = SUBSCRIPTION_BODY_ERROR_PATTERNS.some((pattern) => pattern.test(summary));
  if (!hasErrorText) return null;

  const statusMatch =
    summary.match(/\b(?:status|http)\s*[:=]?\s*(\d{3})\b/i) || summary.match(/\b(400|401|403|404|429|5\d\d)\b/);
  const status = statusMatch ? Number(statusMatch[1]) : undefined;
  const message = status ? `HTTP ${status}: ${summary}` : summary;
  const error: ErrorWithStatus = new Error(message);
  if (status) error.status = status;
  return error;
}

async function resolveNodeCountFetchCfOptions(env: Env): Promise<RequestInit> {
  try {
    const storageAdapter = StorageFactory.createAdapter(env) as unknown as StorageAdapter;
    const loaded = await storageAdapter.get<Record<string, unknown>>(STORAGE_KEY_SETTINGS);
    const settings = isRecord(loaded) ? loaded : DEFAULT_SETTINGS;
    if (settings?.skipCertVerify === true) {
      return { cf: { insecureSkipVerify: true } } as RequestInit;
    }
  } catch (error: unknown) {
    console.warn('[NodeHandler] Failed to load certificate verification setting, using secure default:', error);
  }
  return {};
}

// 辅助函数：从响应头提取用户信息
function extractUserInfo(response: Response): Record<string, string | number> | null {
  const userInfoHeader = response?.headers?.get('subscription-userinfo');
  if (userInfoHeader) {
    const info: Record<string, string | number> = {};
    userInfoHeader.split(';').forEach((part) => {
      const [key, value] = part.trim().split('=');
      if (key && value) info[key] = /^\d+$/.test(value) ? Number(value) : value;
    });
    return info;
  }
  return null;
}

function decodeBase64SubscriptionText(text: string): string {
  return tryDecodeBase64Utf8(text);
}

// 辅助函数：从响应体伪节点名称中解析流量和到期信息
// 许多机场会在节点列表中嵌入 "剩余流量：985.4 GB" / "套餐到期：2025-12-31" 等伪节点
function extractUserInfoFromBody(decodedText: string): SubscriptionUserInfo {
  if (!decodedText) return null;

  const info: NonNullable<SubscriptionUserInfo> = {};
  // 解析所有 URI fragment（# 后面的部分）
  const fragments: string[] = [];
  const lines = decodedText.split('\n');
  for (const line of lines) {
    const hashIdx = line.indexOf('#');
    if (hashIdx !== -1) {
      try {
        fragments.push(decodeURIComponent(line.slice(hashIdx + 1).trim()));
      } catch {
        fragments.push(line.slice(hashIdx + 1).trim());
      }
    }
  }
  const fullText = fragments.join('\n');

  // 解析剩余流量（支持多种格式）
  const trafficPatterns = [
    /剩余流量[：:]\s*([\d.]+)\s*(GB|MB|TB|KB)/i,
    /Remaining[：:]\s*([\d.]+)\s*(GB|MB|TB|KB)/i,
    /剩余[：:]\s*([\d.]+)\s*(GB|MB|TB|KB)/i,
    /Traffic[：:]\s*([\d.]+)\s*(GB|MB|TB|KB)/i,
  ];
  for (const pattern of trafficPatterns) {
    const match = fullText.match(pattern);
    if (match) {
      const value = parseFloat(match[1]);
      const unit = match[2].toUpperCase();
      const multipliers: Record<string, number> = {
        KB: 1024,
        MB: 1024 ** 2,
        GB: 1024 ** 3,
        TB: 1024 ** 4,
      };
      const bytes = Math.round(value * (multipliers[unit] || 1));
      // 用 total = bytes, upload = 0, download = 0 表示剩余流量
      info.total = bytes;
      info.upload = 0;
      info.download = 0;
      break;
    }
  }

  // 解析到期时间
  const expirePatterns = [/(?:套餐到期|到期时间|过期时间|Expire)[：:]\s*(.+)/i];
  for (const pattern of expirePatterns) {
    const match = fullText.match(pattern);
    if (match) {
      const expireStr = match[1].trim();
      if (/长期有效|永久|永不过期|unlimited|forever/i.test(expireStr)) {
        // 设置一个非常远的到期时间表示长期有效
        info.expire = Math.floor(new Date('2099-12-31').getTime() / 1000);
      } else {
        // 尝试解析日期
        const dateMatch = expireStr.match(/(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})/);
        if (dateMatch) {
          const ts = new Date(dateMatch[1].replace(/\//g, '-')).getTime();
          if (!isNaN(ts)) {
            info.expire = Math.floor(ts / 1000);
          }
        }
      }
      break;
    }
  }

  // 只有当至少解析到一项信息时才返回
  return Object.keys(info).length > 0 ? info : null;
}

/**
 * 获取订阅节点数量和用户信息
 */
export async function handleNodeCountRequest(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return createErrorResponse('Method Not Allowed', 405);
  }

  try {
    const rawBody = (await readJsonWithLimit(request, JSON_BODY_LIMITS.normal)) as unknown;
    const body = isRecord(rawBody) ? rawBody : {};
    const subUrl = body.url;
    const fetchProxy = body.fetchProxy;
    const plusAsSpace = body.plusAsSpace;
    const customUserAgent = body.userAgent;
    const subscriptionId = typeof body.subscriptionId === 'string' ? body.subscriptionId.trim() : '';
    const shouldPersist = body.persist !== false;

    if (!subUrl || typeof subUrl !== 'string' || !/^https?:\/\//i.test(subUrl)) {
      return createErrorResponse('Invalid or missing url', 400);
    }

    const result: NodeCountResult = { count: 0, userInfo: null };
    let nodeCountRequestSucceeded = false;
    let fetchError: ErrorWithStatus | null = null;

    let requestUrl = subUrl;
    const customHeaders = sanitizeCustomHeaders(body.customHeaders);
    const requestedUserAgent = sanitizeCustomUserAgent(customUserAgent);
    const processedUserAgent = requestedUserAgent || getProcessedUserAgent('v2rayN/7.23', subUrl);
    try {
      assertPublicNetworkUrl(subUrl);
      if (fetchProxy && typeof fetchProxy === 'string' && fetchProxy.trim()) {
        requestUrl = buildFetchProxyUrl(fetchProxy, subUrl, processedUserAgent);
      }
      requestUrl = assertPublicNetworkUrl(requestUrl).toString();
    } catch (urlError: unknown) {
      return createErrorResponse(toHttpError(urlError).message, 400);
    }

    try {
      const fetchOptions: RequestInit = {
        headers: buildSubscriptionRequestHeaders(processedUserAgent, customHeaders),
        redirect: 'follow',
      };
      const trafficFetchOptions: RequestInit = {
        headers: buildSubscriptionRequestHeaders('clash-verge/v2.4.3', customHeaders),
        redirect: 'follow',
      };

      // cf 选项需传给 fetch() 而非 Request()：仅在用户显式启用跳过证书验证时传递
      const cfOptions = await resolveNodeCountFetchCfOptions(env);
      const trafficRequest = createTimeoutFetch(
        requestUrl,
        { ...trafficFetchOptions, ...cfOptions },
        NODE_COUNT_TIMEOUT_MS,
      );
      const nodeCountRequest = createTimeoutFetch(requestUrl, { ...fetchOptions, ...cfOptions }, NODE_COUNT_TIMEOUT_MS);

      // 使用 Promise.allSettled 替换 Promise.all
      const responses = await Promise.allSettled([trafficRequest, nodeCountRequest]);

      // 1. 处理流量请求的结果（无论成功与否均释放响应体，避免 Workers 连接槽泄漏）
      if (responses[0].status === 'fulfilled') {
        try {
          if (responses[0].value.ok) {
            const info = extractUserInfo(responses[0].value);
            if (info) {
              result.userInfo = info;
            }
          } else {
            const reason = `HTTP ${responses[0].value.status}`;
            console.warn(
              `[NodeHandler] Traffic specific request failed (${reason}). Will attempt fallback extraction.`,
            );
          }
        } finally {
          await responses[0].value.body?.cancel?.().catch(() => {});
        }
      } else {
        // 仅记录警告，不视为严重错误，因为我们还有 fallback
        const reason = toHttpError(responses[0].reason).message;
        console.warn(`[NodeHandler] Traffic specific request failed (${reason}). Will attempt fallback extraction.`);
      }

      // 2. 处理节点数请求的结果
      if (responses[1].status === 'fulfilled' && responses[1].value.ok) {
        const nodeCountResponse = responses[1].value;
        const buffer = await nodeCountResponse.arrayBuffer();
        const text = new TextDecoder('utf-8').decode(buffer);

        // 使用与预览功能相同的节点解析逻辑
        try {
          // [回退1] 如果之前的流量请求失败或没拿到数据，尝试从节点请求的响应头中提取
          if (!result.userInfo) {
            const info = extractUserInfo(responses[1].value);
            if (info) {
              console.info('[NodeHandler] Successfully extracted traffic info from node response header (Fallback 1).');
              result.userInfo = info;
            }
          }

          const bodyError = detectSubscriptionBodyError(text);
          if (bodyError) {
            fetchError = bodyError;
            console.warn(`[NodeHandler] Node count response contains upstream error: ${bodyError.message}`);
            throw bodyError;
          }

          // 使用 parseNodeList 函数，与预览功能完全一致，并剔除 127.0.0.1 等系统伪节点
          const parsedNodes = parseNodeList(text, { plusAsSpace: Boolean(plusAsSpace) });
          const realNodes = parsedNodes.filter((node) => isRealProxyNode(node.url));

          // [回退2] 如果响应头中也没有流量信息，尝试从 body 伪节点中解析
          // 这在使用 FetchProxy（如 Vercel）时非常重要，因为代理会丢弃上游响应头
          if (!result.userInfo) {
            const bodyInfo = extractUserInfoFromBody(decodeBase64SubscriptionText(text));
            if (bodyInfo) {
              console.info('[NodeHandler] Successfully extracted traffic info from body fake nodes (Fallback 2).');
              result.userInfo = bodyInfo;
            }
          }

          if (realNodes.length > 0) {
            result.count = realNodes.length;
            nodeCountRequestSucceeded = true;
          } else {
            fetchError = fetchError || new Error('No valid nodes returned from subscription');
            console.warn(
              `[NodeHandler] Node count response parsed successfully but contained no valid nodes for ${subUrl}.`,
            );
          }
        } catch (e: unknown) {
          if (e === fetchError) {
            console.warn(
              `[NodeHandler] Skipping node count fallback because upstream returned an error body: ${toHttpError(e).message}`,
            );
          } else {
            // 解析失败，尝试简单统计并过滤本地伪节点
            console.error('Node count parse error:', e);

            try {
              const processedText = tryDecodeBase64Utf8(text);
              const lineMatches = (processedText.match(NODE_PROTOCOL_GLOBAL_REGEX) || []).filter((nodeUrl) =>
                isRealProxyNode(nodeUrl),
              );
              if (lineMatches.length > 0) {
                result.count = lineMatches.length;
                nodeCountRequestSucceeded = true;
              }
            } catch (error: unknown) {
              // 最后降级到原始文本统计
              console.debug('[NodeHandler] Failed to decode node count response, falling back to raw text:', error);
              const lineMatches = (text.match(NODE_PROTOCOL_GLOBAL_REGEX) || []).filter((nodeUrl) =>
                isRealProxyNode(nodeUrl),
              );
              if (lineMatches.length > 0) {
                result.count = lineMatches.length;
                nodeCountRequestSucceeded = true;
              }
            }
          }
        }
      } else if (responses[1].status === 'rejected') {
        if (!fetchError) fetchError = toHttpError(responses[1].reason);
        console.error('Node count request failed:', responses[1].reason);
      } else if (responses[1].status === 'fulfilled' && !responses[1].value.ok) {
        if (!fetchError) fetchError = new Error(`HTTP ${responses[1].value.status}: ${responses[1].value.statusText}`);
        console.error('Node count request returned error:', responses[1].value.status);
        await responses[1].value.body?.cancel?.().catch(() => {});
      }

      // 检查是否两个请求都失败了
      if (!nodeCountRequestSucceeded) {
        // 两个请求都失败,返回错误信息
        let errorType = 'fetch_failed';
        let errorMessage = 'No valid nodes returned from subscription';

        if (fetchError) {
          if (fetchError.name === 'AbortError' || fetchError.message?.includes('timeout')) {
            errorType = 'timeout';
            errorMessage = '订阅请求超时';
          } else if (fetchError.message?.includes('HTTP')) {
            errorType = 'server';
            errorMessage = fetchError.message;
          } else if (fetchError.message?.includes('network') || fetchError.message?.includes('fetch')) {
            errorType = 'network';
            errorMessage = '网络连接失败';
          } else if (fetchError.message) {
            errorMessage = fetchError.message;
          }
        }

        console.error(`[Node Count] Node count update failed for ${subUrl}: ${errorMessage}`);
        if (shouldPersist && subscriptionId) {
          try {
            const repos = createRepositories(env);
            await repos.subscriptions.updateRuntimeState(subscriptionId, (current) => ({
              ...current,
              ...(current.enableNodeCache !== true ? { nodeCount: 0, userInfo: null } : {}),
              lastError: errorMessage,
              lastUpdate: new Date().toISOString(),
            }));
          } catch (persistErr: unknown) {
            console.warn('[Node Count] Failed to persist failure runtime state:', toHttpError(persistErr).message);
          }
        }
        return createJsonResponse({
          success: false,
          error: errorMessage,
          errorType: errorType,
          status: fetchError?.status || null,
          count: 0,
          userInfo: result.userInfo || null,
        });
      }

      // 只有在至少获取到一个有效信息时，才更新数据库
      if (shouldPersist && result.count > 0) {
        const repos = createRepositories(env);
        const storageAdapter = repos.storage;
        let subToUpdate: Awaited<ReturnType<StorageAdapter['getSubscriptionById']>> = null;
        if (subscriptionId && typeof storageAdapter.getSubscriptionById === 'function') {
          subToUpdate = await storageAdapter.getSubscriptionById(subscriptionId);
        }
        if (!subToUpdate) {
          const originalSubs = (await storageAdapter.getAllSubscriptions({ fresh: true })) || [];
          subToUpdate = originalSubs.find((s) => (subscriptionId ? s.id === subscriptionId : s.url === subUrl)) || null;
        }

        if (subToUpdate) {
          const subExtra = subToUpdate as SubscriptionItem & { lastGoodNodeCount?: number };
          const knownNodeCount = Math.max(Number(subExtra.lastGoodNodeCount) || 0, Number(subExtra.nodeCount) || 0);

          if (isSuspiciousNodeCountDrop(knownNodeCount, result.count)) {
            console.warn(
              `[Node Count] Rejecting suspicious node-count drop for ${subUrl} (${knownNodeCount} known -> ${result.count} fetched)`,
            );
            result.count = knownNodeCount;
            result.protected = true;
            result.lastGoodNodeCount = knownNodeCount;
            return createJsonResponse({
              success: true,
              data: result,
            });
          }

          await repos.subscriptions.updateRuntimeState(subToUpdate.id, (current) => ({
            ...current,
            nodeCount: result.count,
            ...(result.count >= 10 ? { lastGoodNodeCount: result.count } : {}),
            userInfo: result.userInfo as SubscriptionUserInfo,
            lastError: null as unknown as string,
            lastUpdate: new Date().toISOString(),
          }));
        }
      }
    } catch (e: unknown) {
      // 节点计数处理错误
      console.error('Node count processing error:', e);
      return createJsonResponse({
        success: false,
        error: `处理失败: ${toHttpError(e).message}`,
        errorType: 'processing_error',
      });
    }

    return createJsonResponse({
      success: true,
      data: result,
    });
  } catch (e: unknown) {
    return createErrorResponse(`获取节点数量失败: ${toHttpError(e).message}`, 500);
  }
}

/**
 * 批量更新节点信息
 */
export async function handleBatchUpdateNodesRequest(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return createJsonResponse('Method Not Allowed', 405);
  }

  try {
    const rawRequestData = (await readJsonWithLimit(request, JSON_BODY_LIMITS.normal)) as unknown;
    const requestData = isRecord(rawRequestData) ? rawRequestData : {};
    const subscriptionIds = requestData.subscriptionIds;
    const providedSubscriptions = requestData.subscriptions;
    const userAgent =
      typeof requestData.userAgent === 'string' && requestData.userAgent
        ? requestData.userAgent
        : 'MiSub-Batch-Update/1.0';

    // 验证必需参数
    if (!subscriptionIds || !Array.isArray(subscriptionIds) || subscriptionIds.length === 0) {
      return createJsonResponse(
        {
          error: '请提供要更新的订阅ID列表',
        },
        400,
      );
    }

    const storageAdapter = StorageFactory.createAdapter(env) as unknown as StorageAdapter;
    const allSubscriptions = (await storageAdapter.getAllSubscriptions()) || [];
    const subscriptionMap = new Map<string, SubscriptionItem>();
    for (const sub of allSubscriptions) {
      if (sub?.id) {
        subscriptionMap.set(sub.id, sub as SubscriptionItem);
      }
    }
    if (Array.isArray(providedSubscriptions)) {
      for (const sub of providedSubscriptions) {
        if (isRecord(sub) && typeof sub.id === 'string' && sub.id) {
          const existing = subscriptionMap.get(sub.id);
          subscriptionMap.set(sub.id, {
            ...existing,
            ...sub,
          } as SubscriptionItem);
        }
      }
    }

    // 过滤出要更新的订阅（排除已停用及关闭自动刷新的订阅）
    const candidateSubscriptions = subscriptionIds
      .map((id) => (typeof id === 'string' ? subscriptionMap.get(id) : undefined))
      .filter((sub): sub is SubscriptionItem => Boolean(sub && sub.enabled && isRemoteSubscriptionItem(sub)));

    if (candidateSubscriptions.length === 0) {
      return createJsonResponse(
        {
          error: '没有找到需要更新的有效订阅',
        },
        400,
      );
    }

    const targetSubscriptions = filterAutoUpdateSubscriptions(candidateSubscriptions);
    const skippedSubscriptions = candidateSubscriptions.length - targetSubscriptions.length;

    if (targetSubscriptions.length === 0) {
      return createJsonResponse({
        success: true,
        results: [],
        summary: {
          totalSubscriptions: 0,
          successfulUpdates: 0,
          failedUpdates: 0,
          skippedSubscriptions,
          totalNodes: 0,
        },
      });
    }

    // 单个订阅超时时间（毫秒）与并发上限
    const SINGLE_SUB_TIMEOUT = 15000;
    const fetchCfOptions = await resolveNodeCountFetchCfOptions(env);
    const limiter = createConcurrencyLimiter(BATCH_UPDATE_CONCURRENCY);

    // 限流并行获取所有订阅的节点（带真实 AbortController 超时与 SSRF 校验）
    const updatePromises = targetSubscriptions.map((subscription) =>
      limiter(async () => {
        try {
          assertPublicNetworkUrl(subscription.url);
          const customUa =
            typeof subscription.customUserAgent === 'string'
              ? sanitizeCustomUserAgent(subscription.customUserAgent)
              : '';
          const effectiveUserAgent = customUa || getProcessedUserAgent(userAgent, subscription.url);
          let requestUrl = subscription.url;
          if (
            subscription.fetchProxy &&
            typeof subscription.fetchProxy === 'string' &&
            subscription.fetchProxy.trim()
          ) {
            requestUrl = buildFetchProxyUrl(subscription.fetchProxy, subscription.url, effectiveUserAgent);
          }
          requestUrl = assertPublicNetworkUrl(requestUrl).toString();

          const response = await createTimeoutFetch(
            requestUrl,
            {
              headers: buildSubscriptionRequestHeaders(effectiveUserAgent, subscription.customHeaders),
              redirect: 'follow',
              ...fetchCfOptions,
            },
            SINGLE_SUB_TIMEOUT,
          );

          if (!response.ok) {
            await response.body?.cancel?.().catch(() => {});
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
          }

          const text = await response.text();
          const bodyError = detectSubscriptionBodyError(text);
          if (bodyError) {
            throw bodyError;
          }

          let userInfo: SubscriptionUserInfo | Record<string, string | number> | null = extractUserInfo(response);
          if (!userInfo) {
            userInfo = extractUserInfoFromBody(decodeBase64SubscriptionText(text));
          }

          // 使用与预览功能相同的解码和真实节点过滤逻辑，避免 0 节点/仅伪节点响应覆写保护性缓存
          let nodeCount = 0;
          try {
            // 使用 parseNodeList 函数，与预览功能完全一致
            const parsedNodes = parseNodeList(text, {
              plusAsSpace: Boolean(subscription.plusAsSpace),
            });
            nodeCount = parsedNodes.filter((node) => isRealProxyNode(node.url)).length;
          } catch (e: unknown) {
            // 解码失败，尝试简单统计并过滤伪节点
            console.error('Batch update decode error:', e);
            try {
              const processedText = decodeBase64SubscriptionText(text);
              nodeCount = (processedText.match(NODE_PROTOCOL_GLOBAL_REGEX) || []).filter((nodeUrl) =>
                isRealProxyNode(nodeUrl),
              ).length;
            } catch {
              // 如果都失败，使用原始文本进行统计
              nodeCount = (text.match(NODE_PROTOCOL_GLOBAL_REGEX) || []).filter((nodeUrl) =>
                isRealProxyNode(nodeUrl),
              ).length;
            }
          }

          if (nodeCount <= 0) {
            throw new Error('No valid nodes returned from subscription');
          }

          return {
            subscriptionId: subscription.id,
            subscriptionName: subscription.name,
            success: true,
            nodeCount,
            userInfo: userInfo || null,
            error: null,
            lastUpdated: new Date().toISOString(),
          };
        } catch (e: unknown) {
          const errorMessage = e instanceof Error && e.name === 'AbortError' ? '请求超时' : toHttpError(e).message;
          return {
            subscriptionId: subscription.id,
            subscriptionName: subscription.name,
            success: false,
            nodeCount: 0,
            userInfo: null,
            error: errorMessage,
            lastUpdated: new Date().toISOString(),
          };
        }
      }),
    );

    // 等待所有更新完成
    const results = await Promise.all(updatePromises);

    // 仅持久化数据库中实际存在的订阅的运行态字段（绝不触碰 version）
    if (storageAdapter && storageAdapter.type !== 'noop') {
      const persistedIdSet = new Set(allSubscriptions.map((s) => s?.id).filter((id): id is string => Boolean(id)));
      const runtimeUpdates: BatchItemUpdate[] = results
        .filter((r) => persistedIdSet.has(r.subscriptionId))
        .map((r) => ({
          id: r.subscriptionId,
          updater: (current) => {
            if (r.success) {
              return {
                ...current,
                nodeCount: r.nodeCount,
                ...(r.nodeCount >= 10 ? { lastGoodNodeCount: r.nodeCount } : {}),
                userInfo: r.userInfo as SubscriptionUserInfo,
                lastError: null as unknown as string,
                lastUpdate: r.lastUpdated,
              };
            }
            return {
              ...current,
              ...(current.enableNodeCache !== true ? { nodeCount: 0, userInfo: null } : {}),
              lastError: r.error || '更新失败',
              lastUpdate: r.lastUpdated,
            };
          },
        }));

      if (runtimeUpdates.length > 0) {
        try {
          const repos = createRepositories(env, null, { storage: storageAdapter });
          await repos.subscriptions.batchUpdateRuntimeStates(runtimeUpdates);
        } catch (persistError: unknown) {
          console.warn('[Batch Update] Failed to persist runtime states:', toHttpError(persistError).message);
        }
      }
    }

    // 统计结果
    const successfulUpdates = results.filter((r) => r.success);
    const totalNodes = successfulUpdates.reduce((sum, r) => sum + r.nodeCount, 0);

    return createJsonResponse({
      success: true,
      results,
      summary: {
        totalSubscriptions: targetSubscriptions.length,
        successfulUpdates: successfulUpdates.length,
        failedUpdates: targetSubscriptions.length - successfulUpdates.length,
        skippedSubscriptions,
        totalNodes,
      },
    });
  } catch (e: unknown) {
    return createErrorResponse(`批量更新失败: ${toHttpError(e).message}`, 500);
  }
}
