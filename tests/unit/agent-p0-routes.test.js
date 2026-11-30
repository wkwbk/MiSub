import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleApiRequest } from '../../functions/modules/api-router.js';
import { createRepositories } from '../../functions/repositories/index.js';
import { clearSettingsCache } from '../../functions/storage-adapter.js';
import { createMemoryD1 } from '../helpers/memory-d1.js';

function createEnv() {
  return {
    MISUB_DB: createMemoryD1({
      main: {
        storageType: 'd1',
        myToken: 'sub-token-1',
        agentHub: {
          enabled: true,
          endpoint: 'http://master.internal:9090',
          token: 'agent-tk-123',
        },
      },
      subscriptions: [
        {
          id: 'manual-node-1',
          name: 'Manual Node',
          url: 'ss://YWVzLTI1Ni1nY206cGFzcw@1.1.1.1:8388#Manual',
          enabled: true,
        },
      ],
      profiles: [],
      rule_templates: [],
      nodes: [],
    }),
    COOKIE_SECRET: 'test-cookie-signing-key-123456',
    ADMIN_PASSWORD: 'admin-pass-word',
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

async function getSessionCookie(env) {
  const loginRes = await handleApiRequest(
    makeReq('https://example.com/api/login', {
      method: 'POST',
      body: { password: 'admin-pass-word' },
    }),
    env,
  );
  const setCookie = loginRes.headers.get('Set-Cookie') || '';
  const match = setCookie.match(/auth_session=([^;]+)/);
  if (!match) {
    throw new Error('Failed to issue session cookie in test');
  }
  return `auth_session=${match[1]}`;
}

describe('P0 agent & 2FA route boundaries', () => {
  beforeEach(() => {
    clearSettingsCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rejects unauthenticated requests to all new P0 protected endpoints', async () => {
    const env = createEnv();
    const unauthRequests = [
      makeReq('https://example.com/api/auth/2fa/status'),
      makeReq('https://example.com/api/auth/2fa/setup', { method: 'POST' }),
      makeReq('https://example.com/api/agent/hosts'),
      makeReq('https://example.com/api/agent/hosts/h-1/toggle', { method: 'POST' }),
      makeReq('https://example.com/api/agent/outbounds/test', { method: 'POST', body: {} }),
      makeReq('https://example.com/api/agent/workers/w-1/outbounds/test', { method: 'POST', body: {} }),
      makeReq('https://example.com/api/agent/balancers'),
      makeReq('https://example.com/api/agent/observatory'),
      makeReq('https://example.com/api/agent/routing/test', { method: 'POST', body: {} }),
    ];

    for (const req of unauthRequests) {
      const res = await handleApiRequest(req, env);
      expect(res.status).toBe(401);
    }
  });

  it('proxies Host Overrides, Outbound probing, Balancers, Observatory, Route Tester, and syncs hostLinks to nodes', async () => {
    const env = createEnv();
    const cookie = await getSessionCookie(env);
    let hostSyncedInbounds = [
      {
        id: 'ib-1',
        workerId: 'wk-1',
        remark: 'VLESS WS',
        protocol: 'vless',
        port: 443,
        enabled: true,
        clients: [
          {
            id: 'c-1',
            email: 'alice',
            enable: true,
            subSync: true,
            shareLink: 'vless://uuid-1@origin.example:443#alice',
            hostLinks: [
              {
                hostId: 'h-1',
                remark: 'CF-HK',
                address: '104.16.0.1',
                port: 8443,
                shareLink: 'vless://uuid-1@104.16.0.1:8443?sni=cf.example#alice-CF-HK',
              },
            ],
          },
        ],
      },
    ];

    const fetchMock = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      const method = init?.method || 'GET';

      if (url.endsWith('/api/v1/hosts') && method === 'POST') {
        return new Response(
          JSON.stringify({
            host: { id: 'h-1', remark: 'CF-HK', address: '104.16.0.1', port: 8443, enabled: true },
            affectedInbounds: hostSyncedInbounds,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/inbounds') && method === 'GET') {
        return new Response(JSON.stringify({ inbounds: hostSyncedInbounds }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/v1/hosts/h-1/toggle') && method === 'POST') {
        hostSyncedInbounds = [
          {
            id: 'ib-1',
            workerId: 'wk-1',
            remark: 'VLESS WS',
            protocol: 'vless',
            port: 443,
            enabled: true,
            clients: [
              {
                id: 'c-1',
                email: 'alice',
                enable: true,
                subSync: true,
                shareLink: 'vless://uuid-1@origin.example:443#alice',
                hostLinks: [],
              },
            ],
          },
        ];
        return new Response(
          JSON.stringify({
            host: { id: 'h-1', enabled: false },
            affectedInbounds: hostSyncedInbounds,
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }
      if (url.endsWith('/api/v1/outbounds/test') && method === 'POST') {
        return new Response(
          JSON.stringify({ results: [{ tag: 'relay-jp', reachable: true, latencyMs: 42, countryCode: 'JP' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/workers/wk-1/outbounds/test') && method === 'POST') {
        return new Response(
          JSON.stringify({ results: [{ tag: 'direct', reachable: true, latencyMs: 12, countryCode: 'HK' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/balancers') && method === 'POST') {
        return new Response(
          JSON.stringify({ balancer: { id: 'bal-1', tag: 'hk-pool', strategy: 'leastPing', enabled: true } }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/observatory') && method === 'POST') {
        return new Response(
          JSON.stringify({ observatory: { enabled: true, mode: 'observatory', probeInterval: '1m' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/routing/test') && method === 'POST') {
        return new Response(
          JSON.stringify({ matched: true, outboundTag: 'relay-jp', matchedRuleRemark: 'JP Geo' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: `unexpected mock call: ${method} ${url}` }), { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. Create Host Override -> triggers D1 sync of agent hostLinks
    const createHostRes = await handleApiRequest(
      makeReq('https://example.com/api/agent/hosts', {
        method: 'POST',
        cookie,
        body: { remark: 'CF-HK', addresses: ['104.16.0.1'], port: 8443, enabled: true },
      }),
      env,
    );
    expect(createHostRes.status).toBe(201);
    const nodesAfterCreate = await createRepositories(env).nodes.getAllManualNodes({ fresh: true });
    expect(nodesAfterCreate.some((n) => n.id.startsWith('agent:ib-1:c-1:h:h-1:'))).toBe(true);
    expect(nodesAfterCreate.some((n) => n.id === 'manual-node-1')).toBe(true);

    // 2. Toggle Host Override off -> removes host node, preserves manual & primary node
    const toggleHostRes = await handleApiRequest(
      makeReq('https://example.com/api/agent/hosts/h-1/toggle', {
        method: 'POST',
        cookie,
      }),
      env,
    );
    expect(toggleHostRes.status).toBe(200);
    const nodesAfterToggle = await createRepositories(env).nodes.getAllManualNodes({ fresh: true });
    expect(nodesAfterToggle.some((n) => n.id.includes(':h:'))).toBe(false);
    expect(nodesAfterToggle.some((n) => n.id === 'agent:ib-1:c-1')).toBe(true);
    expect(nodesAfterToggle.some((n) => n.id === 'manual-node-1')).toBe(true);

    // 3. Global & Worker outbound test routing (ensures /api/agent/outbounds/test doesn't collide with /:id)
    const globalTestRes = await handleApiRequest(
      makeReq('https://example.com/api/agent/outbounds/test', {
        method: 'POST',
        cookie,
        body: { tags: ['relay-jp'] },
      }),
      env,
    );
    expect(globalTestRes.status).toBe(200);
    expect((await globalTestRes.json()).results[0]).toMatchObject({ tag: 'relay-jp', countryCode: 'JP' });

    const workerTestRes = await handleApiRequest(
      makeReq('https://example.com/api/agent/workers/wk-1/outbounds/test', {
        method: 'POST',
        cookie,
        body: { tags: ['direct'] },
      }),
      env,
    );
    expect(workerTestRes.status).toBe(200);
    expect((await workerTestRes.json()).results[0]).toMatchObject({ tag: 'direct', countryCode: 'HK' });

    // 4. Balancers, Observatory & Route Tester
    const balRes = await handleApiRequest(
      makeReq('https://example.com/api/agent/balancers', {
        method: 'POST',
        cookie,
        body: { tag: 'hk-pool', selector: ['hk-'], strategy: 'leastPing', enabled: true },
      }),
      env,
    );
    expect(balRes.status).toBe(201);

    const obsRes = await handleApiRequest(
      makeReq('https://example.com/api/agent/observatory', {
        method: 'POST',
        cookie,
        body: { enabled: true, mode: 'observatory', probeInterval: '1m' },
      }),
      env,
    );
    expect(obsRes.status).toBe(200);

    const routeTestRes = await handleApiRequest(
      makeReq('https://example.com/api/agent/routing/test', {
        method: 'POST',
        cookie,
        body: { workerId: 'wk-1', domain: 'google.com', port: 443, network: 'tcp' },
      }),
      env,
    );
    expect(routeTestRes.status).toBe(200);
    expect(await routeTestRes.json()).toMatchObject({ matched: true, outboundTag: 'relay-jp' });
  });
});
