/**
 * Master Agent 桥接处理模块（Panel <-> Master Agent <-> Worker Agent）
 * - 将主 Agent 连接配置保存在 settings.agentHub 中（可选，不影响纯 CF Workers 用户）
 * - 统一通过 proxyToMasterAgent 代理转发节点/入站/Client/证书/中转/测速请求
 * - 严禁将上游 Master Agent 的 401/403 透传给浏览器（统一映射为 502，避免触发前端自动退出登录）
 * - 按 `agent:{inboundId}:{clientId}` 幂等同步启用的 Client 节点链接到 MiSub D1 节点库
 */

import type { ManualNodeItem } from '@misub/core/types.js';
import type { BoundRequestContext, Env, StorageAdapter } from '../../types.js';
import { StorageFactory } from '../../storage-adapter.js';
import { createRepositories } from '../../repositories/index.js';
import { STORAGE_KEY_SETTINGS } from '../config.js';
import { createErrorResponse, createJsonResponse, JSON_BODY_LIMITS, readJsonWithLimit } from '../utils.js';

const AGENT_TIMEOUT_MS = 12000;
const UNCONFIGURED_ENDPOINT_MSG = '请先配置并保存 Master Agent 地址';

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

interface UpstreamResult {
  ok: boolean;
  status: number;
  data: Record<string, unknown>;
}

interface UpstreamHostLink {
  hostId?: string;
  remark?: string;
  address?: string;
  port?: number;
  tags?: string[];
  shareLink?: string;
}

interface UpstreamClient {
  id?: string;
  email?: string;
  enable?: boolean;
  expiryTime?: number;
  subSync?: boolean;
  shareLink?: string;
  hostLinks?: UpstreamHostLink[];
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

interface ProxyOptions {
  method?: string;
  body?: unknown;
  timeoutMs?: number;
  successStatus?: number;
  extra?: Record<string, unknown>;
  unconfiguredResponse?: Response;
  onSuccess?: (result: UpstreamResult) => Promise<Record<string, unknown> | void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  const raw = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
  return isRecord(raw) ? raw : null;
}

/**
 * 将上游 Master Agent 的响应安全转换为 MiSub 面板响应。
 * 关键：上游 401/403 必须映射为 502，避免触发前端 http.ts 的 401 自动登出逻辑。
 */
function toSafeProxyResponse(
  result: UpstreamResult,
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
): Promise<UpstreamResult> {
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

async function proxyToMasterAgent(env: Env, targetPath: string, options: ProxyOptions = {}): Promise<Response> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return options.unconfiguredResponse ?? createErrorResponse(UNCONFIGURED_ENDPOINT_MSG, 400);
    }

    const method = options.method || 'GET';
    const init: RequestInit = { method };
    if (options.body !== undefined) {
      init.body = JSON.stringify(options.body);
    }

    const result = await fetchMasterAgent(config.endpoint, config.token, targetPath, init, options.timeoutMs);
    if (!result.ok) {
      return toSafeProxyResponse(result);
    }

    const hookExtra = options.onSuccess ? await options.onSuccess(result) : undefined;
    return toSafeProxyResponse(result, { ...options.extra, ...hookExtra }, options.successStatus);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return createJsonResponse({ success: false, error: msg }, 502);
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
  if (!inbound?.id) {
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
    const remarkName = typeof inbound.remark === 'string' ? inbound.remark.trim() : '';
    const clientName = typeof client.email === 'string' ? client.email.trim() : '';
    const nodeName =
      remarkName && clientName && remarkName !== clientName
        ? `${remarkName} · ${clientName}`
        : clientName || remarkName || `Agent-${inbound.port || ''}`;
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

    const hostLinks = Array.isArray(client.hostLinks) ? client.hostLinks : [];
    for (let idx = 0; idx < hostLinks.length; idx++) {
      const hl = hostLinks[idx];
      if (!hl || typeof hl.shareLink !== 'string' || !hl.shareLink.trim()) continue;
      const hostNodeId = `${prefix}${client.id}:h:${hl.hostId || idx}:${idx}`;
      activeIds.add(hostNodeId);
      const hostRemark = typeof hl.remark === 'string' ? hl.remark.trim() : '';
      const hostNodeName =
        hostRemark && clientName && hostRemark !== clientName
          ? `${hostRemark} · ${clientName}`
          : hostRemark || nodeName;
      const extraTags = Array.isArray(hl.tags)
        ? hl.tags.map((t) => String(t || '').trim()).filter(Boolean)
        : [];
      const mergedTags = Array.from(new Set(['Agent', protoTag, 'Host', ...extraTags]));
      await repos.nodes.save({
        id: hostNodeId,
        name: hostNodeName,
        url: hl.shareLink.trim(),
        enabled: true,
        tags: mergedTags,
        source: 'agent',
        protocol: inbound.protocol || 'vless',
        notes: `Worker: ${inbound.workerId || ''} · Inbound: ${inbound.remark || inbound.id} · Host: ${hl.address || ''}`,
      });
      syncedCount++;
    }
  }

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

async function removeWorkerNodesFromMiSub(
  env: Env,
  context: BoundRequestContext | null,
  workerId: string,
  deletedInboundIds: string[],
): Promise<number> {
  const repos = createRepositories(env, context);
  if (!repos.storage || repos.storage.type === 'noop') return 0;
  const inboundPrefixes = deletedInboundIds.map((id) => `agent:${id}:`);
  const workerNotesPrefix = `Worker: ${workerId} `;
  const allNodes = await repos.nodes.getAllManualNodes({ fresh: true });
  let removed = 0;
  for (const node of allNodes) {
    if (typeof node.id !== 'string' || !node.id.startsWith('agent:')) continue;
    const matchesInbound = inboundPrefixes.some((prefix) => node.id.startsWith(prefix));
    const matchesWorkerNotes = typeof node.notes === 'string' && node.notes.startsWith(workerNotesPrefix);
    if (matchesInbound || matchesWorkerNotes) {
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
    const rawBody = await readJsonObject(request);
    if (!rawBody) {
      return createErrorResponse('Invalid JSON payload', 400);
    }

    const { storageAdapter, rawSettings, config: current } = await loadAgentConfig(env);
    const enabled = rawBody.enabled !== undefined ? Boolean(rawBody.enabled) : current.enabled;
    const rawEndpoint = typeof rawBody.endpoint === 'string' ? rawBody.endpoint.trim() : current.endpoint;
    const endpoint = rawEndpoint ? normalizeAgentEndpoint(rawEndpoint) : '';
    const token =
      typeof rawBody.token === 'string' ? rawBody.token.trim() || current.token : current.token;

    const nextConfig: AgentHubConfig = {
      ...DEFAULT_AGENT_HUB_CONFIG,
      enabled,
      endpoint,
      token,
    };

    await storageAdapter.put(STORAGE_KEY_SETTINGS, {
      ...rawSettings,
      agentHub: nextConfig,
    });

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
      const rawBody = await readJsonObject(request).catch(() => null);
      if (rawBody) {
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

export function handleAgentWorkers(env: Env): Promise<Response> {
  return proxyToMasterAgent(env, '/api/v1/workers', {
    extra: { configured: true },
    unconfiguredResponse: createJsonResponse({ success: true, workers: [], configured: false }),
  });
}

export function handleAgentWorkerDelete(
  env: Env,
  workerId: string,
  context: BoundRequestContext | null,
): Promise<Response> {
  const cleanId = workerId.trim();
  return proxyToMasterAgent(env, `/api/v1/workers/${encodeURIComponent(cleanId)}`, {
    method: 'DELETE',
    onSuccess: async (result) => {
      const deletedInboundIds = Array.isArray(result.data.deletedInboundIds)
        ? result.data.deletedInboundIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];
      const removedNodesCount = await removeWorkerNodesFromMiSub(env, context, cleanId, deletedInboundIds);
      return { removedNodesCount };
    },
  });
}

export function handleAgentInboundsList(env: Env): Promise<Response> {
  return proxyToMasterAgent(env, '/api/v1/inbounds', {
    extra: { configured: true },
    unconfiguredResponse: createJsonResponse({ success: true, inbounds: [], configured: false }),
  });
}

function inboundSyncHook(env: Env, context: BoundRequestContext | null, includeFlag = false) {
  return async (result: UpstreamResult) => {
    const inbound = isRecord(result.data.inbound) ? (result.data.inbound as unknown as UpstreamInbound) : null;
    const syncStats = await syncInboundClientsToMiSub(env, context, inbound);
    return includeFlag
      ? { ...syncStats, syncedToMiSub: syncStats.syncedCount > 0 }
      : syncStats;
  };
}

function affectedInboundsSyncHook(env: Env, context: BoundRequestContext | null) {
  return async (result: UpstreamResult) => {
    let syncedCount = 0;
    let removedCount = 0;
    const affected = Array.isArray(result.data.affectedInbounds)
      ? (result.data.affectedInbounds as unknown as UpstreamInbound[])
      : [];
    for (const ib of affected) {
      const stats = await syncInboundClientsToMiSub(env, context, ib);
      syncedCount += stats.syncedCount;
      removedCount += stats.removedCount;
    }
    return { syncedCount, removedCount };
  };
}

export async function handleAgentInboundDeployTemplate(
  request: Request,
  env: Env,
  context: BoundRequestContext | null,
): Promise<Response> {
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody || !Array.isArray(rawBody.workerIds) || !Array.isArray(rawBody.presets)) {
    return createErrorResponse('请选择目标主机与模板预设', 400);
  }
  return proxyToMasterAgent(env, '/api/v1/inbounds/deploy-template', {
    method: 'POST',
    body: rawBody,
    timeoutMs: 25000,
    successStatus: 201,
    onSuccess: async (result) => {
      let syncedCount = 0;
      let removedCount = 0;
      const createdInbounds = Array.isArray(result.data.createdInbounds)
        ? (result.data.createdInbounds as unknown as UpstreamInbound[])
        : [];
      for (const ib of createdInbounds) {
        const stats = await syncInboundClientsToMiSub(env, context, ib);
        syncedCount += stats.syncedCount;
        removedCount += stats.removedCount;
      }
      return { syncedCount, removedCount };
    },
  });
}

export async function handleAgentGlobalOutbounds(
  request: Request,
  env: Env,
  outboundId?: string,
): Promise<Response> {
  const basePath = '/api/v1/outbounds';
  const targetPath = outboundId ? `${basePath}/${encodeURIComponent(outboundId.trim())}` : basePath;

  if (request.method === 'GET' && !outboundId) {
    return proxyToMasterAgent(env, targetPath, {
      extra: { configured: true },
      unconfiguredResponse: createJsonResponse({ success: true, outbounds: [], configured: false }),
    });
  }

  let body: Record<string, unknown> | undefined;
  if (request.method === 'POST' || request.method === 'PUT') {
    const parsed = await readJsonObject(request).catch(() => null);
    if (!parsed) {
      return createErrorResponse('Invalid JSON payload', 400);
    }
    body = parsed;
  }

  return proxyToMasterAgent(env, targetPath, {
    method: request.method,
    body,
    successStatus: request.method === 'POST' ? 201 : undefined,
  });
}

export async function handleAgentGlobalOutboundToggle(
  request: Request,
  env: Env,
  outboundId: string,
): Promise<Response> {
  const rawBody = (await readJsonObject(request).catch(() => null)) || {};
  return proxyToMasterAgent(env, `/api/v1/outbounds/${encodeURIComponent(outboundId.trim())}/toggle`, {
    method: 'POST',
    body: rawBody,
  });
}

export async function handleAgentRoutingProfiles(
  request: Request,
  env: Env,
  profileId?: string,
): Promise<Response> {
  const basePath = '/api/v1/routing-profiles';
  const targetPath = profileId ? `${basePath}/${encodeURIComponent(profileId.trim())}` : basePath;

  if (request.method === 'GET' && !profileId) {
    return proxyToMasterAgent(env, targetPath, {
      extra: { configured: true },
      unconfiguredResponse: createJsonResponse({ success: true, profiles: [], configured: false }),
    });
  }

  let body: Record<string, unknown> | undefined;
  if (request.method === 'POST' || request.method === 'PUT') {
    const parsed = await readJsonObject(request).catch(() => null);
    if (!parsed) {
      return createErrorResponse('Invalid JSON payload', 400);
    }
    body = parsed;
  }

  return proxyToMasterAgent(env, targetPath, {
    method: request.method,
    body,
    successStatus: request.method === 'POST' ? 201 : undefined,
  });
}

export async function handleAgentRoutingProfileToggle(
  request: Request,
  env: Env,
  profileId: string,
): Promise<Response> {
  const rawBody = (await readJsonObject(request).catch(() => null)) || {};
  return proxyToMasterAgent(env, `/api/v1/routing-profiles/${encodeURIComponent(profileId.trim())}/toggle`, {
    method: 'POST',
    body: rawBody,
  });
}

export function handleAgentUsersList(env: Env): Promise<Response> {
  return proxyToMasterAgent(env, '/api/v1/users', {
    extra: { configured: true },
    unconfiguredResponse: createJsonResponse({ success: true, users: [], configured: false }),
  });
}

export async function handleAgentUserCreate(
  request: Request,
  env: Env,
  context: BoundRequestContext | null,
): Promise<Response> {
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody) {
    return createErrorResponse('Invalid JSON payload', 400);
  }
  return proxyToMasterAgent(env, '/api/v1/users', {
    method: 'POST',
    body: rawBody,
    successStatus: 201,
    onSuccess: affectedInboundsSyncHook(env, context),
  });
}

export async function handleAgentUserUpdate(
  request: Request,
  env: Env,
  userId: string,
  context: BoundRequestContext | null,
): Promise<Response> {
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody) {
    return createErrorResponse('Invalid JSON payload', 400);
  }
  const id = encodeURIComponent(userId.trim());
  return proxyToMasterAgent(env, `/api/v1/users/${id}`, {
    method: 'PUT',
    body: rawBody,
    onSuccess: affectedInboundsSyncHook(env, context),
  });
}

export function handleAgentUserDelete(
  env: Env,
  userId: string,
  context: BoundRequestContext | null,
): Promise<Response> {
  const id = encodeURIComponent(userId.trim());
  return proxyToMasterAgent(env, `/api/v1/users/${id}`, {
    method: 'DELETE',
    onSuccess: affectedInboundsSyncHook(env, context),
  });
}

export async function handleAgentUserToggle(
  request: Request,
  env: Env,
  userId: string,
  context: BoundRequestContext | null,
): Promise<Response> {
  const rawBody = (await readJsonObject(request).catch(() => null)) || {};
  const id = encodeURIComponent(userId.trim());
  return proxyToMasterAgent(env, `/api/v1/users/${id}/toggle`, {
    method: 'POST',
    body: rawBody,
    onSuccess: affectedInboundsSyncHook(env, context),
  });
}

export async function handleAgentUserResetTraffic(
  request: Request,
  env: Env,
  userId: string,
  context: BoundRequestContext | null,
): Promise<Response> {
  const rawBody = (await readJsonObject(request).catch(() => null)) || {};
  const id = encodeURIComponent(userId.trim());
  return proxyToMasterAgent(env, `/api/v1/users/${id}/reset-traffic`, {
    method: 'POST',
    body: rawBody,
    onSuccess: affectedInboundsSyncHook(env, context),
  });
}

export async function handleAgentUsersBatch(
  request: Request,
  env: Env,
  context: BoundRequestContext | null,
): Promise<Response> {
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody || typeof rawBody.action !== 'string' || !Array.isArray(rawBody.ids)) {
    return createErrorResponse('Invalid batch payload', 400);
  }
  return proxyToMasterAgent(env, '/api/v1/users/batch', {
    method: 'POST',
    body: {
      action: rawBody.action,
      ids: rawBody.ids,
    },
    timeoutMs: 25000,
    onSuccess: affectedInboundsSyncHook(env, context),
  });
}

export async function handleAgentInboundCreate(
  request: Request,
  env: Env,
  context: BoundRequestContext | null,
): Promise<Response> {
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody) {
    return createErrorResponse('Invalid JSON payload', 400);
  }
  return proxyToMasterAgent(env, '/api/v1/inbounds', {
    method: 'POST',
    body: rawBody,
    successStatus: 201,
    onSuccess: inboundSyncHook(env, context, true),
  });
}

export async function handleAgentInboundUpdate(
  request: Request,
  env: Env,
  inboundId: string,
  context: BoundRequestContext | null,
): Promise<Response> {
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody) {
    return createErrorResponse('Invalid JSON payload', 400);
  }
  const id = encodeURIComponent(inboundId.trim());
  return proxyToMasterAgent(env, `/api/v1/inbounds/${id}`, {
    method: 'PUT',
    body: rawBody,
    onSuccess: inboundSyncHook(env, context),
  });
}

export async function handleAgentInboundToggle(
  request: Request,
  env: Env,
  inboundId: string,
  context: BoundRequestContext | null,
): Promise<Response> {
  const rawBody = (await readJsonObject(request).catch(() => null)) || {};
  const id = encodeURIComponent(inboundId.trim());
  return proxyToMasterAgent(env, `/api/v1/inbounds/${id}/toggle`, {
    method: 'POST',
    body: rawBody,
    onSuccess: inboundSyncHook(env, context),
  });
}

export function handleAgentInboundDelete(
  env: Env,
  inboundId: string,
  context: BoundRequestContext | null,
): Promise<Response> {
  const cleanId = inboundId.trim();
  return proxyToMasterAgent(env, `/api/v1/inbounds/${encodeURIComponent(cleanId)}`, {
    method: 'DELETE',
    onSuccess: async () => ({
      removedCount: await removeInboundNodesFromMiSub(env, context, cleanId),
    }),
  });
}

export async function handleAgentInboundsBatch(
  request: Request,
  env: Env,
  context: BoundRequestContext | null,
): Promise<Response> {
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody || typeof rawBody.action !== 'string' || !Array.isArray(rawBody.ids)) {
    return createErrorResponse('Invalid batch payload', 400);
  }
  return proxyToMasterAgent(env, '/api/v1/inbounds/batch', {
    method: 'POST',
    body: {
      action: rawBody.action,
      ids: rawBody.ids,
    },
    timeoutMs: 25000,
    onSuccess: async (result) => {
      let syncedCount = 0;
      let removedCount = 0;
      const updatedInbounds = Array.isArray(result.data.updatedInbounds)
        ? (result.data.updatedInbounds as unknown as UpstreamInbound[])
        : [];
      for (const ib of updatedInbounds) {
        const stats = await syncInboundClientsToMiSub(env, context, ib);
        syncedCount += stats.syncedCount;
        removedCount += stats.removedCount;
      }
      const deletedIds = Array.isArray(result.data.deletedIds)
        ? result.data.deletedIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : [];
      for (const id of deletedIds) {
        removedCount += await removeInboundNodesFromMiSub(env, context, id);
      }
      return { syncedCount, removedCount };
    },
  });
}

export async function handleAgentInboundClientOp(
  request: Request,
  env: Env,
  inboundId: string,
  clientId: string | undefined,
  context: BoundRequestContext | null,
): Promise<Response> {
  const basePath = `/api/v1/inbounds/${encodeURIComponent(inboundId.trim())}/clients`;
  const targetPath = clientId ? `${basePath}/${encodeURIComponent(clientId.trim())}` : basePath;

  let body: Record<string, unknown> | undefined;
  if (request.method === 'POST' || request.method === 'PUT') {
    const parsed = await readJsonObject(request).catch(() => null);
    if (!parsed) {
      return createErrorResponse('Invalid JSON payload', 400);
    }
    body = parsed;
  }

  return proxyToMasterAgent(env, targetPath, {
    method: request.method,
    body,
    onSuccess: inboundSyncHook(env, context),
  });
}

export async function handleAgentResetTraffic(
  request: Request,
  env: Env,
  inboundId: string,
  clientId: string | undefined,
  context: BoundRequestContext | null,
): Promise<Response> {
  const rawBody = (await readJsonObject(request).catch(() => null)) || {};
  const basePath = `/api/v1/inbounds/${encodeURIComponent(inboundId.trim())}`;
  const targetPath = clientId
    ? `${basePath}/clients/${encodeURIComponent(clientId.trim())}/reset-traffic`
    : `${basePath}/reset-traffic`;

  return proxyToMasterAgent(env, targetPath, {
    method: 'POST',
    body: rawBody,
    onSuccess: inboundSyncHook(env, context),
  });
}

export function handleAgentRealityKeyPair(env: Env): Promise<Response> {
  return proxyToMasterAgent(env, '/api/v1/xray/reality-keypair', { method: 'POST' });
}

export function handleAgentUUID(env: Env): Promise<Response> {
  return proxyToMasterAgent(env, '/api/v1/xray/uuid', { method: 'GET' });
}

async function handleWorkerResourceProxy(
  request: Request,
  env: Env,
  workerId: string,
  resource: 'outbounds' | 'routing',
  itemId?: string,
): Promise<Response> {
  const basePath = `/api/v1/workers/${encodeURIComponent(workerId.trim())}/${resource}`;
  const targetPath = itemId ? `${basePath}/${encodeURIComponent(itemId.trim())}` : basePath;

  let body: Record<string, unknown> | undefined;
  if (request.method === 'POST' || request.method === 'PUT') {
    const parsed = await readJsonObject(request).catch(() => null);
    if (!parsed) {
      return createErrorResponse('Invalid JSON payload', 400);
    }
    body = parsed;
  }

  return proxyToMasterAgent(env, targetPath, {
    method: request.method,
    body,
    successStatus: request.method === 'POST' ? 201 : undefined,
  });
}

export function handleAgentWorkerOutbounds(
  request: Request,
  env: Env,
  workerId: string,
  outboundId?: string,
): Promise<Response> {
  return handleWorkerResourceProxy(request, env, workerId, 'outbounds', outboundId);
}

export function handleAgentWorkerRouting(
  request: Request,
  env: Env,
  workerId: string,
  ruleId?: string,
): Promise<Response> {
  return handleWorkerResourceProxy(request, env, workerId, 'routing', ruleId);
}

export async function handleAgentProbe(request: Request, env: Env): Promise<Response> {
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody || !Array.isArray(rawBody.targets) || rawBody.targets.length === 0) {
    return createErrorResponse('请提供至少一个测速目标', 400);
  }
  return proxyToMasterAgent(env, '/api/v1/probe', {
    method: 'POST',
    timeoutMs: 45000,
    body: {
      targets: rawBody.targets,
      timeoutMs: Number(rawBody.timeoutMs) || 5000,
      mode: typeof rawBody.mode === 'string' ? rawBody.mode : 'latency',
      testUrl: typeof rawBody.testUrl === 'string' ? rawBody.testUrl : undefined,
      downloadUrl: typeof rawBody.downloadUrl === 'string' ? rawBody.downloadUrl : undefined,
    },
  });
}

export async function handleAgentWorkerCommand(
  request: Request,
  env: Env,
  workerId: string,
): Promise<Response> {
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody || typeof rawBody.action !== 'string') {
    return createErrorResponse('请指定有效的远控指令 action', 400);
  }
  return proxyToMasterAgent(env, `/api/v1/workers/${encodeURIComponent(workerId.trim())}/command`, {
    method: 'POST',
    body: {
      action: rawBody.action,
      proxyPrefix: typeof rawBody.proxyPrefix === 'string' ? rawBody.proxyPrefix : undefined,
      useMasterProxy: Boolean(rawBody.useMasterProxy),
    },
  });
}

export function handleAgentWorkerNetDiag(env: Env, workerId: string): Promise<Response> {
  return proxyToMasterAgent(env, `/api/v1/workers/${encodeURIComponent(workerId.trim())}/netdiag`, {
    method: 'GET',
    timeoutMs: 12000,
  });
}

export async function handleAgentNotifyConfig(request: Request, env: Env): Promise<Response> {
  if (request.method === 'GET') {
    return proxyToMasterAgent(env, '/api/v1/notify/config', { method: 'GET', timeoutMs: 12000 });
  }
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody) {
    return createErrorResponse('Invalid JSON payload', 400);
  }
  return proxyToMasterAgent(env, '/api/v1/notify/config', {
    method: 'POST',
    body: rawBody,
    timeoutMs: 12000,
  });
}

export function handleAgentNotifyTest(env: Env): Promise<Response> {
  return proxyToMasterAgent(env, '/api/v1/notify/test', {
    method: 'POST',
    body: {},
    timeoutMs: 20000,
  });
}

export function handleAgentWorkerLogs(env: Env, workerId: string): Promise<Response> {
  return proxyToMasterAgent(env, `/api/v1/workers/${encodeURIComponent(workerId.trim())}/logs`, {
    method: 'GET',
  });
}

export function handleAgentWorkerConfigPreview(env: Env, workerId: string): Promise<Response> {
  return proxyToMasterAgent(env, `/api/v1/workers/${encodeURIComponent(workerId.trim())}/config-preview`, {
    method: 'GET',
  });
}

export function handleAgentStateExport(env: Env): Promise<Response> {
  return proxyToMasterAgent(env, '/api/v1/state/export', {
    method: 'GET',
    timeoutMs: 20000,
  });
}

export async function handleAgentStateImport(request: Request, env: Env): Promise<Response> {
  const raw = await readJsonWithLimit(request, JSON_BODY_LIMITS.large).catch(() => null);
  if (!isRecord(raw)) {
    return createErrorResponse('请上传有效的 Master Agent JSON 备份文件', 400);
  }
  return proxyToMasterAgent(env, '/api/v1/state/import', {
    method: 'POST',
    body: raw,
    timeoutMs: 25000,
  });
}

export async function handleAgentWorkerCertIssue(
  request: Request,
  env: Env,
  workerId: string,
): Promise<Response> {
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody || typeof rawBody.domain !== 'string' || !rawBody.domain.trim()) {
    return createErrorResponse('请提供需要签发证书的域名', 400);
  }
  return proxyToMasterAgent(env, `/api/v1/workers/${encodeURIComponent(workerId.trim())}/certs/issue`, {
    method: 'POST',
    body: {
      domain: rawBody.domain.trim(),
      email: typeof rawBody.email === 'string' ? rawBody.email.trim() : undefined,
    },
  });
}

export async function handleAgentCloudflareConfig(request: Request, env: Env): Promise<Response> {
  if (request.method === 'GET') {
    return proxyToMasterAgent(env, '/api/v1/cloudflare/config', { method: 'GET', timeoutMs: 20000 });
  }
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody) {
    return createErrorResponse('Invalid JSON payload', 400);
  }
  return proxyToMasterAgent(env, '/api/v1/cloudflare/config', {
    method: 'POST',
    body: {
      token: typeof rawBody.token === 'string' ? rawBody.token.trim() : '',
      clear: Boolean(rawBody.clear),
    },
    timeoutMs: 20000,
  });
}

export function handleAgentCloudflareZones(env: Env): Promise<Response> {
  return proxyToMasterAgent(env, '/api/v1/cloudflare/zones', { method: 'GET', timeoutMs: 20000 });
}

export async function handleAgentCloudflareDns(
  request: Request,
  env: Env,
  zoneId: string,
  recordId?: string,
): Promise<Response> {
  const basePath = `/api/v1/cloudflare/zones/${encodeURIComponent(zoneId.trim())}/dns`;
  const targetPath = recordId ? `${basePath}/${encodeURIComponent(recordId.trim())}` : basePath;

  let body: Record<string, unknown> | undefined;
  if (request.method === 'POST' || request.method === 'PUT') {
    const parsed = await readJsonObject(request).catch(() => null);
    if (!parsed) {
      return createErrorResponse('Invalid JSON payload', 400);
    }
    body = parsed;
  }

  return proxyToMasterAgent(env, targetPath, {
    method: request.method,
    body,
    timeoutMs: 20000,
    successStatus: request.method === 'POST' ? 201 : undefined,
  });
}

export async function handleAgentMasterCerts(request: Request, env: Env): Promise<Response> {
  if (request.method === 'GET') {
    return proxyToMasterAgent(env, '/api/v1/certs', { method: 'GET', timeoutMs: 12000 });
  }
  const rawBody = await readJsonObject(request).catch(() => null);
  if (!rawBody || typeof rawBody.domain !== 'string' || !rawBody.domain.trim()) {
    return createErrorResponse('请提供需要签发证书的域名（支持 *.example.com）', 400);
  }
  return proxyToMasterAgent(env, '/api/v1/certs', {
    method: 'POST',
    body: {
      domain: rawBody.domain.trim(),
      email: typeof rawBody.email === 'string' ? rawBody.email.trim() : undefined,
    },
    timeoutMs: 90000,
    successStatus: 201,
  });
}

export async function handleAgentMasterCertPush(
  request: Request,
  env: Env,
  domain: string,
): Promise<Response> {
  const rawBody = (await readJsonObject(request).catch(() => null)) || {};
  const workerIds = Array.isArray(rawBody.workerIds)
    ? rawBody.workerIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  return proxyToMasterAgent(env, `/api/v1/certs/${encodeURIComponent(domain.trim())}/push`, {
    method: 'POST',
    body: {
      workerIds,
      all: Boolean(rawBody.all),
    },
    timeoutMs: 20000,
  });
}

export async function handleAgentHosts(
  request: Request,
  env: Env,
  hostId?: string,
  context: BoundRequestContext | null = null,
): Promise<Response> {
  const basePath = '/api/v1/hosts';
  const targetPath = hostId ? `${basePath}/${encodeURIComponent(hostId.trim())}` : basePath;

  if (request.method === 'GET' && !hostId) {
    return proxyToMasterAgent(env, targetPath, {
      extra: { configured: true },
      unconfiguredResponse: createJsonResponse({ success: true, hosts: [], configured: false }),
    });
  }

  let body: Record<string, unknown> | undefined;
  if (request.method === 'POST' || request.method === 'PUT') {
    const parsed = await readJsonObject(request).catch(() => null);
    if (!parsed) {
      return createErrorResponse('Invalid JSON payload', 400);
    }
    body = parsed;
  }

  return proxyToMasterAgent(env, targetPath, {
    method: request.method,
    body,
    successStatus: request.method === 'POST' ? 201 : undefined,
    onSuccess: request.method !== 'GET' ? affectedInboundsSyncHook(env, context) : undefined,
  });
}

export async function handleAgentHostToggle(
  request: Request,
  env: Env,
  hostId: string,
  context: BoundRequestContext | null = null,
): Promise<Response> {
  const rawBody = (await readJsonObject(request).catch(() => null)) || {};
  return proxyToMasterAgent(env, `/api/v1/hosts/${encodeURIComponent(hostId.trim())}/toggle`, {
    method: 'POST',
    body: rawBody,
    onSuccess: affectedInboundsSyncHook(env, context),
  });
}

export async function handleAgentGlobalOutboundsTest(request: Request, env: Env): Promise<Response> {
  const rawBody = (await readJsonObject(request).catch(() => null)) || {};
  return proxyToMasterAgent(env, '/api/v1/outbounds/test', {
    method: 'POST',
    body: rawBody,
    timeoutMs: 45000,
  });
}

export async function handleAgentWorkerOutboundsTest(
  request: Request,
  env: Env,
  workerId: string,
): Promise<Response> {
  const rawBody = (await readJsonObject(request).catch(() => null)) || {};
  return proxyToMasterAgent(env, `/api/v1/workers/${encodeURIComponent(workerId.trim())}/outbounds/test`, {
    method: 'POST',
    body: rawBody,
    timeoutMs: 45000,
  });
}

export async function handleAgentBalancers(
  request: Request,
  env: Env,
  balancerId?: string,
): Promise<Response> {
  const basePath = '/api/v1/balancers';
  const targetPath = balancerId ? `${basePath}/${encodeURIComponent(balancerId.trim())}` : basePath;

  if (request.method === 'GET' && !balancerId) {
    return proxyToMasterAgent(env, targetPath, {
      extra: { configured: true },
      unconfiguredResponse: createJsonResponse({ success: true, balancers: [], configured: false }),
    });
  }

  let body: Record<string, unknown> | undefined;
  if (request.method === 'POST' || request.method === 'PUT') {
    const parsed = await readJsonObject(request).catch(() => null);
    if (!parsed) {
      return createErrorResponse('Invalid JSON payload', 400);
    }
    body = parsed;
  }

  return proxyToMasterAgent(env, targetPath, {
    method: request.method,
    body,
    successStatus: request.method === 'POST' ? 201 : undefined,
  });
}

export async function handleAgentBalancerToggle(
  request: Request,
  env: Env,
  balancerId: string,
): Promise<Response> {
  const rawBody = (await readJsonObject(request).catch(() => null)) || {};
  return proxyToMasterAgent(env, `/api/v1/balancers/${encodeURIComponent(balancerId.trim())}/toggle`, {
    method: 'POST',
    body: rawBody,
  });
}

export async function handleAgentObservatory(request: Request, env: Env): Promise<Response> {
  if (request.method === 'GET') {
    return proxyToMasterAgent(env, '/api/v1/observatory', {
      extra: { configured: true },
      unconfiguredResponse: createJsonResponse({
        success: true,
        observatory: {
          enabled: false,
          probeUrl: 'https://www.gstatic.com/generate_204',
          probeInterval: '1m',
          enableConcurrency: false,
        },
        configured: false,
      }),
    });
  }
  const parsed = await readJsonObject(request).catch(() => null);
  if (!parsed) {
    return createErrorResponse('Invalid JSON payload', 400);
  }
  return proxyToMasterAgent(env, '/api/v1/observatory', {
    method: 'POST',
    body: parsed,
  });
}

export async function handleAgentRoutingTest(request: Request, env: Env): Promise<Response> {
  const parsed = await readJsonObject(request).catch(() => null);
  if (!parsed || typeof parsed.workerId !== 'string' || !parsed.workerId.trim()) {
    return createErrorResponse('请选择目标主机', 400);
  }
  return proxyToMasterAgent(env, '/api/v1/routing/test', {
    method: 'POST',
    body: parsed,
    timeoutMs: 12000,
  });
}

export async function exportMasterAgentStateSnapshot(env: Env): Promise<{
  configured: boolean;
  ok: boolean;
  snapshot?: Record<string, unknown>;
  error?: string;
}> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return { configured: false, ok: false };
    }
    const result = await fetchMasterAgent(config.endpoint, config.token, '/api/v1/state/export', { method: 'GET' }, 20000);
    if (!result.ok) {
      return {
        configured: true,
        ok: false,
        error: typeof result.data.error === 'string' ? result.data.error : `HTTP ${result.status}`,
      };
    }
    return {
      configured: true,
      ok: true,
      snapshot: result.data,
    };
  } catch (error) {
    return {
      configured: true,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function importMasterAgentStateSnapshot(
  env: Env,
  snapshot: Record<string, unknown>,
): Promise<{ configured: boolean; ok: boolean; error?: string }> {
  try {
    const { config } = await loadAgentConfig(env);
    if (!config.endpoint) {
      return { configured: false, ok: false, error: UNCONFIGURED_ENDPOINT_MSG };
    }
    const result = await fetchMasterAgent(
      config.endpoint,
      config.token,
      '/api/v1/state/import',
      { method: 'POST', body: JSON.stringify(snapshot) },
      25000,
    );
    if (!result.ok) {
      return {
        configured: true,
        ok: false,
        error: typeof result.data.error === 'string' ? result.data.error : `HTTP ${result.status}`,
      };
    }
    return { configured: true, ok: true };
  } catch (error) {
    return {
      configured: true,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
