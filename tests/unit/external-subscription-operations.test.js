import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleApiRequest } from '../../functions/modules/api-router.js';
import { createMemoryD1 } from '../helpers/memory-d1.js';

function createEnv({ settings = {}, subscriptions = [], profiles = [] } = {}) {
  return {
    MISUB_DB: createMemoryD1({
      main: {
        externalApi: { enabled: true, tokens: [{ name: 'default', token: 'misub_ok' }] },
        ...settings,
      },
      subscriptions: subscriptions,
      profiles: profiles,
    }),
    COOKIE_SECRET: 'stable-cookie-secret',
    ADMIN_PASSWORD: 'secret-password',
  };
}

function createRequest(path, { method = 'GET', body } = {}) {
  return new Request(`https://example.com/api/ext/v1${path}`, {
    method,
    headers: {
      Authorization: 'Bearer misub_ok',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('external subscription batch/validate/refresh operations', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('validates a candidate remote subscription url and returns node diagnostics', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            `proxies:\n  - name: HK 01\n    type: trojan\n    server: hk.example.com\n    port: 443\n    password: pass\n`,
            {
              status: 200,
              headers: {
                'subscription-userinfo': 'upload=1; download=2; total=3; expire=4',
              },
            },
          ),
      ),
    );

    const response = await handleApiRequest(
      createRequest('/subscriptions/validate', {
        method: 'POST',
        body: {
          url: 'https://example.com/subscription',
          userAgent: 'clash-verge/v2.4.3',
        },
      }),
      createEnv(),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({
      valid: true,
      nodeCount: 1,
      requestedUrl: 'https://example.com/subscription',
      effectiveUserAgent: 'clash-verge/v2.4.3',
    });
    expect(body.data.userInfo).toEqual({ upload: 1, download: 2, total: 3, expire: 4 });
  });

  it('refreshes a single stored subscription and persists nodeCount userInfo and lastUpdate', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            `proxies:\n  - name: SG 01\n    type: trojan\n    server: sg.example.com\n    port: 443\n    password: pass\n`,
            {
              status: 200,
              headers: {
                'subscription-userinfo': 'upload=11; download=22; total=33; expire=44',
              },
            },
          ),
      ),
    );

    const env = createEnv({
      subscriptions: [{ id: 'sub-1', name: 'Airport A', url: 'https://example.com/sub-a', enabled: true }],
    });

    const response = await handleApiRequest(
      createRequest('/subscriptions/sub-1/refresh', {
        method: 'POST',
        body: {},
      }),
      env,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      id: 'sub-1',
      success: true,
      nodeCount: 1,
      userInfo: { upload: 11, download: 22, total: 33, expire: 44 },
    });
    expect(body.data.lastUpdated).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const listResponse = await handleApiRequest(createRequest('/subscriptions'), env);
    const listBody = await listResponse.json();
    expect(listBody.data[0]).toMatchObject({
      id: 'sub-1',
      nodeCount: 1,
      userInfo: { upload: 11, download: 22, total: 33, expire: 44 },
    });
    expect(listBody.data[0].lastUpdate).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('batch refreshes multiple stored subscriptions and persists per-item failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request) => {
        if (request.url.includes('sub-a')) {
          return new Response(
            `proxies:\n  - name: HK 01\n    type: trojan\n    server: hk.example.com\n    port: 443\n    password: pass\n`,
            { status: 200 },
          );
        }
        return new Response('Forbidden', { status: 403, statusText: 'Forbidden' });
      }),
    );

    const env = createEnv({
      subscriptions: [
        { id: 'sub-1', name: 'Airport A', url: 'https://example.com/sub-a', enabled: true },
        { id: 'sub-2', name: 'Airport B', url: 'https://example.com/sub-b', enabled: true },
      ],
    });

    const response = await handleApiRequest(
      createRequest('/subscriptions/batch-refresh', {
        method: 'POST',
        body: { subscriptionIds: ['sub-1', 'sub-2'] },
      }),
      env,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.summary).toMatchObject({
      total: 2,
      succeeded: 1,
      failed: 1,
      totalNodes: 1,
    });
    expect(body.data.results).toEqual([
      expect.objectContaining({ id: 'sub-1', success: true, nodeCount: 1, lastError: '' }),
      expect.objectContaining({
        id: 'sub-2',
        success: false,
        nodeCount: 0,
        lastError: 'HTTP 403: Forbidden',
      }),
    ]);

    const listResponse = await handleApiRequest(createRequest('/subscriptions'), env);
    const listBody = await listResponse.json();
    expect(listBody.data).toEqual([
      expect.objectContaining({ id: 'sub-1', nodeCount: 1, lastError: '' }),
      expect.objectContaining({
        id: 'sub-2',
        nodeCount: 0,
        lastError: 'HTTP 403: Forbidden',
      }),
    ]);
  });

  it('forwards and persists customHeaders and preserves cached nodeCount on failure when enableNodeCache is true', async () => {
    const fetchSpy = vi.fn(async (request) => {
      if (String(request.url).includes('sub-cached')) {
        return new Response('Upstream Down', { status: 503, statusText: 'Service Unavailable' });
      }
      return new Response(
        `proxies:\n  - name: HK 01\n    type: trojan\n    server: hk.example.com\n    port: 443\n    password: pass\n`,
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchSpy);

    const env = createEnv({
      subscriptions: [
        {
          id: 'sub-cached',
          name: 'Cached Airport',
          url: 'https://example.com/sub-cached',
          enabled: true,
          enableNodeCache: true,
          nodeCount: 42,
          userInfo: { upload: 5, download: 6, total: 100 },
        },
      ],
    });

    const createRes = await handleApiRequest(
      createRequest('/subscriptions', {
        method: 'POST',
        body: {
          name: 'Custom Header Sub',
          url: 'https://example.com/sub-headers',
          userAgent: 'MiSub-Ext/2.0',
          customHeaders: { 'X-HWID': 'ext-hwid-9', Host: 'blocked.example.com' },
        },
      }),
      env,
    );
    expect(createRes.status).toBe(201);
    const createdBody = await createRes.json();
    expect(createdBody.data.customHeaders).toEqual({ 'X-HWID': 'ext-hwid-9' });

    const createdId = createdBody.data.id;
    const refreshNewRes = await handleApiRequest(
      createRequest(`/subscriptions/${createdId}/refresh`, { method: 'POST', body: {} }),
      env,
    );
    expect(refreshNewRes.status).toBe(200);
    const headerSubCalls = fetchSpy.mock.calls
      .filter(([req]) => req.url.includes('sub-headers'))
      .map(([req]) => req);
    expect(headerSubCalls.length).toBeGreaterThanOrEqual(2);
    expect(headerSubCalls.every((req) => req.headers.get('x-hwid') === 'ext-hwid-9')).toBe(true);
    expect(headerSubCalls.some((req) => req.headers.get('user-agent') === 'MiSub-Ext/2.0')).toBe(true);

    const cachedRefreshRes = await handleApiRequest(
      createRequest('/subscriptions/sub-cached/refresh', { method: 'POST', body: {} }),
      env,
    );
    expect(cachedRefreshRes.status).toBe(200);
    const cachedRefreshBody = await cachedRefreshRes.json();
    expect(cachedRefreshBody.data.success).toBe(false);
    expect(cachedRefreshBody.data.nodeCount).toBe(42);
    expect(cachedRefreshBody.data.userInfo).toEqual({ upload: 5, download: 6, total: 100 });
  });
});
