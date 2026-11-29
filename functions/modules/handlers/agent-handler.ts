/**
 * Master Agent 桥接处理模块（Panel <-> Master Agent <-> Worker Agent）
 * - 将主 Agent 连接配置保存在 settings.agentHub 中（可选，不影响纯 CF Workers 用户）
 * - 代理转发节点/入站/Client/密钥生成/测速请求至主 Agent
 * - 严禁将上游 Master Agent 的 401 状态码透传给浏览器（防止触发 MiSub 全局退出登录）
 * - 按 `agent:{inboundId}:{clientId}` 幂等同步启用的 Client 节点链接到 MiSub D1 节点库
 */

import type { ManualNodeItem } from '@misub/core/types.js';
import type { BoundRequestContext, Env, StorageAdapter } from '../../types.js';
import { StorageFactory } from '../../storage-adapter.js';
import { createRepositories } from '../../repositories/index.js';
import { STORAGE_KEY_SETTINGS } from '../config.js';
import { createErrorResponse, createJsonResponse, JSON_BODY_LIMITS, readJsonWithLimit } from '../utils.js';

const AGENT_TIMEOUT_MS = 12000;

export interface AgentHubConfig {
  enabled: boolean;
  endpoint: string;
  token: string;
}

const DEFAULT_AGENT_HUB_CONFIG: AgentHubConfig = {
  enabled: false,
  endpoint: '',
  token: '',
};

interface UpstreamClient {
  id?: string;
  email?: string;
  enable?: boolean;
  expiryTime?: number;
  subSync?: boolean;
  shareLink?: string;
}

interface UpstreamInbound {
  id?: string;
  workerId?: string;
  remark?: string;
  protocol?: string;
  port?: number;
  enabled?: boolean;
  clients?: UpstreamClient[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 将上游 Master Agent 的响应安全转换为 MiSub 面板响应。
 * 关键：上游 401/403 必须映射为 502，避免触发前端 http.ts 的 401 自动登出逻辑。
 */
function toSafeProxyResponse(
  result: { ok: boolean; status: number; data: Record<string, unknown> },
  extra: Record<string, unknown> = {},
  successStatus?: number,
): Response {
  if (result.ok) {
    return createJsonResponse(
      {
        ...result.data,
        ...extra,
        success: result.data.success !== false,
      },
      successStatus ?? (result.status || 200),
    );
  }

  if (result.status === 401 || result.status === 403) {
    return createJsonResponse(
      {
        ...result.data,
        ...extra,
        success: false,
        upstreamStatus: result.status,
        error: 'Master Agent 鉴权失败：请检查 Token 是否填写且与主 Agent 一致',
      },
      502,
    );
  }

  return createJsonResponse(
    {
      ...result.data,
      ...extra,
      success: false,
      upstreamStatus: result.status,
    },
    result.status >= 400 && result.status < 600 ? result.status : 502,
  );
}

export function normalizeAgentEndpoint(rawUrl: unknown): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('请填写 Master Agent 地址（如 http://127.0.0.1:18080 或 Tunnel 域名）');
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const withProtocol = hasScheme ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withProtocol);
  } catch {
    throw new Error('Master Agent 地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Master Agent 地址仅支持 http 或 https 协议');
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

async function loadAgentConfig(
  env: Env,
): Promise<{ storageAdapter: StorageAdapter; rawSettings: Record<string, unknown>; config: AgentHubConfig }> {
  const storageAdapter = StorageFactory.createAdapter(env) as unknown as StorageAdapter;
  const loadedSettings = await storageAdapter.get<Record<string, unknown>>(STORAGE_KEY_SETTINGS, 'json', {
    fresh: true,
  });
  const rawSettings = isRecord(loadedSettings) ? loadedSettings : {};
  const rawAgent = isRecord(rawSettings.agentHub) ? rawSettings.agentHub : {};
  const config: AgentHubConfig = {
    enabled: Boolean(rawAgent.enabled),
    endpoint: typeof rawAgent.endpoint === 'string' ? rawAgent.endpoint.trim() : '',
    token: typeof rawAgent.token === 'string' ? rawAgent.token.trim() : '',
  };
  return { storageAdapter, rawSettings, config };
}

async function fetchMasterAgent(
  endpoint: string,
  token: string,
  path: string,
  init: RequestInit = {},
  timeoutMs = AGENT_TIMEOUT_MS,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  try {
    const resp = await fetch(`${endpoint}${path}`, {
      ...init,
      headers,
      signal: controller.signal,
    });
    const text = await resp.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        const json = JSON.parse(text) as unknown;
        parsed = isRecord(json) ? json : { data: json };
      } catch {
        parsed = { rawText: text.slice(0, 300) };
      }
    }
    return { ok: resp.ok, status: resp.status, data: parsed };
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('连接 Master Agent 超时，请检查服务是否启动或网络连通性');
    }
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`无法连接 Master Agent: ${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 幂等同步一个 Inbound 下所有勾选 subSync 且启用的 Client 到 MiSub D1 节点库。
 * 节点 ID 格式固定为 `agent:{inboundId}:{clientId}`，避免重复插入并自动清理已禁用/移除的节点。
 */
async function syncInboundClientsToMiSub(
  env: Env,
  context: BoundRequestContext | null,
  inbound: UpstreamInbound | null,
): Promise<{ syncedCount: number; removedCount: number }> {
  if (!inbound || !inbound.id) {
    return { syncedCount: 0, removedCount: 0 };
  }
  const repos = createRepositories(env, context);
  if (!repos.storage || repos.storage.type === 'noop') {
    return { syncedCount: 0, removedCount: 0 };
  }

  const prefix = `agent:${inbound.id}:`;
  const nowMs = Date.now();
  const clients = Array.isArray(inbound.clients) ? inbound.clients : [];
  const activeIds = new Set<string>();
  let syncedCount = 0;

  const inboundEnabled = inbound.enabled !== false;
  const protoTag = typeof inbound.protocol === 'string' && inbound.protocol ? inbound.protocol.toUpperCase() : 'AGENT';

  for (const client of clients) {
    if (!client?.id) continue;
    const isExpired = typeof client.expiryTime === 'number' && client.expiryTime > 0 && client.expiryTime <= nowMs;
    const shouldSync =
      inboundEnabled &&
      client.enable === true &&
      client.subSync === true &&
      !isExpired &&
      typeof client.shareLink === 'string' &&
      client.shareLink.trim().length > 0;

    if (!shouldSync) continue;

    const nodeId = `${prefix}${client.id}`;
    activeIds.add(nodeId);
    const nodeName = (client.email && client.email.trim()) || (inbound.remark && inbound.remark.trim()) || `Agent-${inbound.port || ''}`;
    const nodeItem: ManualNodeItem = {
      id: nodeId,
      name: nodeName,
      url: client.shareLink!.trim(),
      enabled: true,
      tags: ['Agent', protoTag],
      source: 'agent',
      protocol: inbound.protocol || 'vless',
      notes: `Worker: ${inbound.workerId || ''} · Inbound: ${inbound.remark || inbound.id}`,
    };
    await repos.nodes.save(nodeItem);
    syncedCount++;
  }

  // 清理该入站下不再需要同步的旧节点
  let removedCount = 0;
  const allNodes = await repos.nodes.getAllManualNodes({ fresh: true });
  for (const node of allNodes) {
    if (typeof node.id === 'string' && node.id.startsWith(prefix) && !activeIds.has(node.id)) {
      await repos.nodes.deleteById(node.id);
      removedCount++;
    }
  }

  return { syncedCount, removedCount };
}

async function removeInboundNodesFromMiSub(
  env: Env,
  context: BoundRequestContext | null,
  inboundId: string,
): Promise<number> {
  const repos = createRepositories(env, context);
  if (!repos.storage || repos.storage.type === 'noop') return 0;
  const prefix = `agent:${inboundId}:`;
  const allNodes = await repos.nodes.getAllManualNodes({ fresh: true });
  let removed = 0;
  for (const node of allNodes) {
    if (typeof node.id === 'string' && node.id.startsWith(prefix)) {
      await repos.nodes.deleteById(node.id);
      removed++;
    }
  }
  return removed;
}

export async function handleAgentConfigGet(env: Env): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    return createJsonResponse({
      success: true,
      config: {
        enabled: config.enabled,
        endpoint: config.endpoint,
        hasToken: Boolean(config.token),
      },
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createErrorResponse(msg, 500);
  }
}

export async function handleAgentConfigSave(request: Request, env: Env): Promise<Response> {
  try {
    const rawBody = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
    if (!isRecord(rawBody)) {
      return createErrorResponse('Invalid JSON payload', 400);
    }

    const { storageAdapter, rawSettings, config: current } = await loadAgentConfig(env);
    const enabled = rawBody.enabled !== undefined ? Boolean(rawBody.enabled) : current.enabled;
    const rawEndpoint = typeof rawBody.endpoint === 'string' ? rawBody.endpoint.trim() : current.endpoint;
    const endpoint = rawEndpoint ? normalizeAgentEndpoint(rawEndpoint) : '';
    const token =
      typeof rawBody.token === 'string'
        ? rawBody.token.trim() || current.token
        : current.token;

    const nextConfig: AgentHubConfig = {
      ...DEFAULT_AGENT_HUB_CONFIG,
      enabled,
      endpoint,
      token,
    };

    const nextSettings = {
      ...rawSettings,
      agentHub: nextConfig,
    };
    await storageAdapter.put(STORAGE_KEY_SETTINGS, nextSettings);

    return createJsonResponse({
      success: true,
      config: {
        enabled: nextConfig.enabled,
        endpoint: nextConfig.endpoint,
        hasToken: Boolean(nextConfig.token),
      },
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createErrorResponse(msg, 400);
  }
}

export async function handleAgentHealth(request: Request, env: Env): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    let endpoint = config.endpoint;
    let token = config.token;

    if (request.method === 'POST') {
      const rawBody = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal).catch(() => null);
      if (isRecord(rawBody)) {
        if (typeof rawBody.endpoint === 'string' && rawBody.endpoint.trim()) {
          endpoint = normalizeAgentEndpoint(rawBody.endpoint);
        }
        if (typeof rawBody.token === 'string' && rawBody.token.trim()) {
          token = rawBody.token.trim();
        }
      }
    }

    if (!endpoint) {
      return createJsonResponse({ success: false, error: '尚未配置 Master Agent 地址' }, 400);
    }

    const result = await fetchMasterAgent(endpoint, token, '/api/v1/health', { method: 'GET' });
    return toSafeProxyResponse(result);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}

export async function handleAgentWorkers(env: Env): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return createJsonResponse({ success: true, workers: [], configured: false });
    }
    const result = await fetchMasterAgent(config.endpoint, config.token, '/api/v1/workers', { method: 'GET' });
    return toSafeProxyResponse(result, { configured: true });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}

export async function handleAgentInboundsList(env: Env): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return createJsonResponse({ success: true, inbounds: [], configured: false });
    }
    const result = await fetchMasterAgent(config.endpoint, config.token, '/api/v1/inbounds', { method: 'GET' });
    return toSafeProxyResponse(result, { configured: true });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}

export async function handleAgentInboundCreate(
  request: Request,
  env: Env,
  context: BoundRequestContext | null,
): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return createErrorResponse('请先配置并保存 Master Agent 地址', 400);
    }

    const rawBody = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
    if (!isRecord(rawBody)) {
      return createErrorResponse('Invalid JSON payload', 400);
    }

    const result = await fetchMasterAgent(config.endpoint, config.token, '/api/v1/inbounds', {
      method: 'POST',
      body: JSON.stringify(rawBody),
    });

    if (!result.ok) {
      return toSafeProxyResponse(result);
    }

    const inbound = isRecord(result.data.inbound) ? (result.data.inbound as unknown as UpstreamInbound) : null;
    const syncStats = await syncInboundClientsToMiSub(env, context, inbound);

    return toSafeProxyResponse(result, {
      syncedCount: syncStats.syncedCount,
      removedCount: syncStats.removedCount,
      syncedToMiSub: syncStats.syncedCount > 0,
    }, 201);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}

export async function handleAgentInboundUpdate(
  request: Request,
  env: Env,
  inboundId: string,
  context: BoundRequestContext | null,
): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return createErrorResponse('请先配置并保存 Master Agent 地址', 400);
    }

    const rawBody = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
    if (!isRecord(rawBody)) {
      return createErrorResponse('Invalid JSON payload', 400);
    }

    const id = encodeURIComponent(inboundId.trim());
    const result = await fetchMasterAgent(config.endpoint, config.token, `/api/v1/inbounds/${id}`, {
      method: 'PUT',
      body: JSON.stringify(rawBody),
    });

    if (!result.ok) {
      return toSafeProxyResponse(result);
    }

    const inbound = isRecord(result.data.inbound) ? (result.data.inbound as unknown as UpstreamInbound) : null;
    const syncStats = await syncInboundClientsToMiSub(env, context, inbound);

    return toSafeProxyResponse(result, {
      syncedCount: syncStats.syncedCount,
      removedCount: syncStats.removedCount,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}

export async function handleAgentInboundDelete(
  env: Env,
  inboundId: string,
  context: BoundRequestContext | null,
): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return createErrorResponse('请先配置并保存 Master Agent 地址', 400);
    }
    const cleanId = inboundId.trim();
    const result = await fetchMasterAgent(
      config.endpoint,
      config.token,
      `/api/v1/inbounds/${encodeURIComponent(cleanId)}`,
      { method: 'DELETE' },
    );

    if (!result.ok) {
      return toSafeProxyResponse(result);
    }

    const removedCount = await removeInboundNodesFromMiSub(env, context, cleanId);
    return toSafeProxyResponse(result, { removedCount });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}

export async function handleAgentInboundClientOp(
  request: Request,
  env: Env,
  inboundId: string,
  clientId: string | undefined,
  context: BoundRequestContext | null,
): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return createErrorResponse('请先配置并保存 Master Agent 地址', 400);
    }

    const basePath = `/api/v1/inbounds/${encodeURIComponent(inboundId.trim())}/clients`;
    const targetPath = clientId ? `${basePath}/${encodeURIComponent(clientId.trim())}` : basePath;

    const init: RequestInit = { method: request.method };
    if (request.method === 'POST' || request.method === 'PUT') {
      const rawBody = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
      if (!isRecord(rawBody)) {
        return createErrorResponse('Invalid JSON payload', 400);
      }
      init.body = JSON.stringify(rawBody);
    }

    const result = await fetchMasterAgent(config.endpoint, config.token, targetPath, init);
    if (!result.ok) {
      return toSafeProxyResponse(result);
    }

    const inbound = isRecord(result.data.inbound) ? (result.data.inbound as unknown as UpstreamInbound) : null;
    const syncStats = await syncInboundClientsToMiSub(env, context, inbound);

    return toSafeProxyResponse(result, {
      syncedCount: syncStats.syncedCount,
      removedCount: syncStats.removedCount,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}

export async function handleAgentResetTraffic(
  request: Request,
  env: Env,
  inboundId: string,
  clientId: string | undefined,
  context: BoundRequestContext | null,
): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return createErrorResponse('请先配置并保存 Master Agent 地址', 400);
    }

    const rawBody = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal).catch(() => ({}));
    const basePath = `/api/v1/inbounds/${encodeURIComponent(inboundId.trim())}`;
    const targetPath = clientId
      ? `${basePath}/clients/${encodeURIComponent(clientId.trim())}/reset-traffic`
      : `${basePath}/reset-traffic`;

    const result = await fetchMasterAgent(config.endpoint, config.token, targetPath, {
      method: 'POST',
      body: JSON.stringify(isRecord(rawBody) ? rawBody : {}),
    });
    if (!result.ok) {
      return toSafeProxyResponse(result);
    }

    const inbound = isRecord(result.data.inbound) ? (result.data.inbound as unknown as UpstreamInbound) : null;
    const syncStats = await syncInboundClientsToMiSub(env, context, inbound);

    return toSafeProxyResponse(result, {
      syncedCount: syncStats.syncedCount,
      removedCount: syncStats.removedCount,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}

export async function handleAgentRealityKeyPair(env: Env): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return createErrorResponse('请先配置并保存 Master Agent 地址', 400);
    }
    const result = await fetchMasterAgent(config.endpoint, config.token, '/api/v1/xray/reality-keypair', {
      method: 'POST',
    });
    return toSafeProxyResponse(result);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}

export async function handleAgentUUID(env: Env): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return createErrorResponse('请先配置并保存 Master Agent 地址', 400);
    }
    const result = await fetchMasterAgent(config.endpoint, config.token, '/api/v1/xray/uuid', {
      method: 'GET',
    });
    return toSafeProxyResponse(result);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}

export async function handleAgentWorkerOutbounds(
  request: Request,
  env: Env,
  workerId: string,
  outboundId?: string,
): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return createErrorResponse('请先配置并保存 Master Agent 地址', 400);
    }

    const basePath = `/api/v1/workers/${encodeURIComponent(workerId.trim())}/outbounds`;
    const targetPath = outboundId ? `${basePath}/${encodeURIComponent(outboundId.trim())}` : basePath;
    const init: RequestInit = { method: request.method };

    if (request.method === 'POST' || request.method === 'PUT') {
      const rawBody = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
      if (!isRecord(rawBody)) {
        return createErrorResponse('Invalid JSON payload', 400);
      }
      init.body = JSON.stringify(rawBody);
    }

    const result = await fetchMasterAgent(config.endpoint, config.token, targetPath, init);
    return toSafeProxyResponse(result, {}, result.ok && request.method === 'POST' ? 201 : undefined);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}

export async function handleAgentWorkerRouting(
  request: Request,
  env: Env,
  workerId: string,
  ruleId?: string,
): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return createErrorResponse('请先配置并保存 Master Agent 地址', 400);
    }

    const basePath = `/api/v1/workers/${encodeURIComponent(workerId.trim())}/routing`;
    const targetPath = ruleId ? `${basePath}/${encodeURIComponent(ruleId.trim())}` : basePath;
    const init: RequestInit = { method: request.method };

    if (request.method === 'POST' || request.method === 'PUT') {
      const rawBody = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
      if (!isRecord(rawBody)) {
        return createErrorResponse('Invalid JSON payload', 400);
      }
      init.body = JSON.stringify(rawBody);
    }

    const result = await fetchMasterAgent(config.endpoint, config.token, targetPath, init);
    return toSafeProxyResponse(result, {}, result.ok && request.method === 'POST' ? 201 : undefined);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}

export async function handleAgentProbe(request: Request, env: Env): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return createErrorResponse('请先配置并保存 Master Agent 地址', 400);
    }
    const rawBody = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
    if (!isRecord(rawBody) || !Array.isArray(rawBody.targets) || rawBody.targets.length === 0) {
      return createErrorResponse('请提供至少一个测速目标', 400);
    }

    const result = await fetchMasterAgent(
      config.endpoint,
      config.token,
      '/api/v1/probe',
      {
        method: 'POST',
        body: JSON.stringify({
          targets: rawBody.targets,
          timeoutMs: Number(rawBody.timeoutMs) || 5000,
          mode: typeof rawBody.mode === 'string' ? rawBody.mode : 'latency',
          testUrl: typeof rawBody.testUrl === 'string' ? rawBody.testUrl : undefined,
          downloadUrl: typeof rawBody.downloadUrl === 'string' ? rawBody.downloadUrl : undefined,
        }),
      },
      45000,
    );
    return toSafeProxyResponse(result);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
  }
}
