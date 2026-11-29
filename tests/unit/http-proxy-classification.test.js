import { describe, expect, it, vi, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  isExplicitManualHttpProxyUrl,
  isHttpProxyNodeUrl,
  isManualNodeItem,
  isRemoteSubscriptionItem,
  isValidManualNodeUrl,
  isValidRemoteSubscriptionUrl,
} from '@misub/core/utils/url-validators.js';
import { parseHttpsUrlToNodeIR } from '@misub/core/ir/url-parsers/basic.js';
import { isManualNodeRecord } from '../../functions/storage/d1-schema.js';
import { generateCombinedNodeList } from '../../functions/services/subscription-service.js';
import { handleProfileMode } from '../../functions/modules/subscription/core/profile-handler.js';
import { handleMisubRequest } from '../../functions/modules/subscription/core/main-handler.js';
import { shouldCheckSubscriptionNotification } from '../../functions/modules/api-handler.js';
import { extractNodeUrls, extractSubscriptionUrls } from '../../functions/modules/handlers/telegram/utils.js';
import { extractSubscriptionTagNames } from '@/composables/useSubscriptionBulkImport.js';
import { createSignedToken, getSessionSigningSecret } from '../../functions/modules/auth-middleware.js';
import { COOKIE_NAME } from '../../functions/modules/config.js';
import { isManualNodeEntry } from '@/composables/manual-nodes/filters.js';
import { useDataStore } from '@/stores/useDataStore.js';
import { useSubscriptions } from '@/composables/useSubscriptions.js';
import { useManualNodes } from '@/composables/useManualNodes.js';
import { createMemoryD1 } from '../helpers/memory-d1.js';
import { handleApiRequest as handleRouterRequest } from '../../functions/modules/api-router.js';

vi.mock('@/stores/useToastStore.js', () => ({
  useToastStore: () => ({ showToast: vi.fn() }),
}));

async function createAuthedEnv(db) {
  const env = {
    ADMIN_PASSWORD: 'test-admin-password',
    COOKIE_SECRET: 'test-cookie-secret',
    MISUB_DB: db,
  };
  const signingKey = await getSessionSigningSecret(env);
  const token = await createSignedToken(signingKey, String(Date.now()));
  return {
    env,
    cookie: `${COOKIE_NAME}=${token}`,
  };
}

function makeAuthedRequest(urlPath, cookie, { method = 'GET', body } = {}) {
  const rawBody = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  return {
    url: `https://example.com${urlPath}`,
    method,
    headers: {
      Cookie: cookie,
      Origin: 'https://example.com',
      ...(rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(rawBody !== undefined
      ? {
          async text() {
            return rawBody;
          },
          async json() {
            return JSON.parse(rawBody);
          },
          async arrayBuffer() {
            return new TextEncoder().encode(rawBody).buffer;
          },
        }
      : {}),
  };
}

describe('#515 HTTP(S) 代理节点与机场订阅分类统一', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('历史普通 HTTP(S) 机场订阅保持为订阅分类，不误伤', () => {
    const subscriptionUrls = [
      'https://example.com/subscription',
      'http://airport.example.com:8080/api/v1/client/subscribe?token=abc123',
      'http://airport.example.com:2053/sub?email=user@example.com',
      'https://airport.example.com/sub#my-note',
      'http://proxy.example.com:8080',
    ];

    for (const url of subscriptionUrls) {
      expect(isHttpProxyNodeUrl(url)).toBe(false);
      expect(isValidRemoteSubscriptionUrl(url)).toBe(true);
      expect(isRemoteSubscriptionItem({ id: 's1', url })).toBe(true);
      expect(isManualNodeItem({ id: 's1', url })).toBe(false);
      expect(isManualNodeRecord({ id: 's1', url })).toBe(false);
      expect(isManualNodeEntry({ id: 's1', url })).toBe(false);
    }
  });

  it('带认证或端口+#备注的 HTTP(S) 代理 URI 统一识别为手动节点', () => {
    const proxyNodeUrls = [
      'http://alice:secret@1.2.3.4:8080',
      'https://alice:secret@proxy.example.com',
      'http://alice:secret@1.2.3.4:8080#HK-HTTP',
      'http://1.2.3.4:8080#US-HTTP',
      'https://proxy.example.com:8443?sni=proxy.example.com&allowInsecure=1#US-HTTPS',
      'https://[2001:db8::1]:8443#v6-HTTP',
    ];

    for (const url of proxyNodeUrls) {
      expect(isHttpProxyNodeUrl(url)).toBe(true);
      expect(isValidRemoteSubscriptionUrl(url)).toBe(false);
      expect(isValidManualNodeUrl(url)).toBe(true);
      expect(isManualNodeItem({ id: 'n1', url })).toBe(true);
      expect(isRemoteSubscriptionItem({ id: 'n1', url })).toBe(false);
      expect(isManualNodeRecord({ id: 'n1', url })).toBe(true);
      expect(isManualNodeEntry({ id: 'n1', url })).toBe(true);
    }
  });

  it('显式无认证端口 HTTP(S) 代理允许作为手动节点保存，但不会误判含路径/token 的机场链接', () => {
    expect(isExplicitManualHttpProxyUrl('http://1.2.3.4:8080')).toBe(true);
    expect(isExplicitManualHttpProxyUrl('https://proxy.example.com:8443')).toBe(true);
    expect(isValidManualNodeUrl('http://1.2.3.4:8080')).toBe(true);
    expect(isValidManualNodeUrl('https://airport.example.com/api/v1/client/subscribe?token=abc')).toBe(false);
    expect(isValidManualNodeUrl('http://airport.example.com:8080/sub')).toBe(false);
  });

  it('parseHttpsUrlToNodeIR 正确处理默认端口与 fragment 中的 @ 符号', () => {
    const defaultHttp = parseHttpsUrlToNodeIR('http://alice:secret@proxy.example.com#NodeA', false);
    expect(defaultHttp).toMatchObject({
      name: 'NodeA',
      protocol: 'http',
      server: 'proxy.example.com',
      port: 80,
      auth: { username: 'alice', password: 'secret' },
    });

    const atInRemark = parseHttpsUrlToNodeIR('http://1.2.3.4:8080#user@tag', false);
    expect(atInRemark).toMatchObject({
      name: 'user@tag',
      protocol: 'http',
      server: '1.2.3.4',
      port: 8080,
      auth: { username: '', password: '' },
    });
  });

  it('POST /api/nodes 写入无认证 HTTP 代理节点时自动落入 D1 nodes 表且前端识别为手动节点', async () => {
    const db = createMemoryD1();
    const { env, cookie } = await createAuthedEnv(db);

    const res = await handleRouterRequest(
      makeAuthedRequest('/api/nodes', cookie, {
        method: 'POST',
        body: {
          name: 'HTTP-NoAuth',
          url: 'http://198.51.100.2:8080',
          enabled: true,
        },
      }),
      env,
    );
    expect(res.status).toBe(201);
    const created = (await res.json()).data;
    expect(created.isManualNode).toBe(true);
    expect(db.tables.nodes.has(created.id)).toBe(true);
    expect(db.tables.subscriptions.has(created.id)).toBe(false);

    setActivePinia(createPinia());
    const dataStore = useDataStore();
    dataStore.overwriteSubscriptions([
      created,
      {
        id: 'sub-1',
        name: 'Airport',
        url: 'https://airport.example.com/sub',
        enabled: true,
        tags: [],
      },
    ]);

    const { subscriptions } = useSubscriptions();
    const { manualNodes } = useManualNodes(() => {});
    expect(manualNodes.value.map((n) => n.id)).toEqual([created.id]);
    expect(subscriptions.value.map((s) => s.id)).toEqual(['sub-1']);
  });

  it('订阅聚合与 profile-handler 正确分流 HTTP(S) 手动节点与带端口机场订阅', async () => {
    const fetchSpy = vi.fn(async () => new Response('ss://YWVzLTEyOC1nY206cGFzcw@hk.example.com:8388#AirportNode', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const misubs = [
      { id: 'n-auth', name: 'HTTP-Auth', url: 'http://u:p@1.2.3.4:8080', enabled: true },
      { id: 'n-remark', name: 'HTTP-Remark', url: 'http://5.6.7.8:3128#RemarkProxy', enabled: true },
      { id: 'n-flag', name: 'HTTP-Explicit', url: 'https://9.10.11.12:8443', isManualNode: true, enabled: true },
      { id: 's-port', name: 'PortAirport', url: 'http://airport.example.com:2053/sub/token', enabled: true },
    ];

    const combined = await generateCombinedNodeList(
      {},
      { enableAccessLog: false, enableFlagEmoji: false },
      'ClashMeta',
      misubs,
      '',
      { enableManualNodes: false, enableSubscriptions: false },
      false,
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][0].url).toBe('http://airport.example.com:2053/sub/token');
    expect(combined).toContain('http://u:p@1.2.3.4:8080#HTTP-Auth');
    expect(combined).toContain('http://5.6.7.8:3128#HTTP-Remark');
    expect(combined).toContain('https://9.10.11.12:8443#HTTP-Explicit');
    expect(combined).toContain('#AirportNode');

    const db = createMemoryD1({
      subscriptions: [{ id: 's-port', name: 'PortAirport', url: 'http://airport.example.com:2053/sub/token', enabled: true }],
      nodes: [{ id: 'n-remark', name: 'HTTP-Remark', url: 'http://5.6.7.8:3128#RemarkProxy', enabled: true }],
      profiles: [
        {
          id: 'p1',
          name: 'Mixed',
          enabled: true,
          subscriptions: ['s-port'],
          manualNodes: ['n-remark'],
        },
      ],
    });
    const profileResult = await handleProfileMode(
      new Request('https://example.com/api/profile'),
      { MISUB_DB: db },
      'p1',
      'ClashMeta',
      false,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(profileResult.success).toBe(true);
    expect(profileResult.totalCount).toBe(2);
  });

  it('main-handler 包含 profile.manualNodes 中的 HTTP(S) 手动代理节点，不会因 !startsWith(http) 丢弃', async () => {
    const db = createMemoryD1({
      main: { profileToken: 'sub' },
      nodes: [
        {
          id: 'n-http',
          name: 'HTTP-Manual',
          url: 'http://u:p@1.2.3.4:8080#HTTP-Manual',
          isManualNode: true,
          enabled: true,
        },
        {
          id: 'n-https-noauth',
          name: 'HTTPS-Explicit',
          url: 'https://9.10.11.12:8443',
          isManualNode: true,
          enabled: true,
        },
      ],
      profiles: [
        {
          id: 'p-http',
          customId: 'p-http',
          name: 'HTTP-Nodes-Profile',
          enabled: true,
          subscriptions: [],
          manualNodes: ['n-http', 'n-https-noauth'],
        },
      ],
    });

    const response = await handleMisubRequest({
      request: new Request('https://example.com/sub/p-http?nodes', {
        headers: { 'User-Agent': 'clash-verge/v2.4.3' },
      }),
      env: { MISUB_DB: db },
    });

    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('http://u:p@1.2.3.4:8080');
    expect(body).toContain('https://9.10.11.12:8443');
  });

  it('extractSubscriptionTagNames、通知检查及 Telegram 解析器均不误将 HTTP 代理节点当作订阅源', () => {
    const tags = extractSubscriptionTagNames([
      { id: 's1', url: 'https://airport.example.com/sub', tags: ['机场'] },
      { id: 'n1', url: 'http://198.51.100.2:8080', isManualNode: true, tags: ['HTTP节点'] },
      { id: 'n2', url: 'http://u:p@1.2.3.4:8080#Proxy', tags: ['认证HTTP'] },
    ]);
    expect(tags).toEqual(['机场']);

    expect(
      shouldCheckSubscriptionNotification({ id: 'n1', url: 'http://198.51.100.2:8080', isManualNode: true, enabled: true }, undefined),
    ).toBe(false);
    expect(
      shouldCheckSubscriptionNotification({ id: 'n2', url: 'http://u:p@1.2.3.4:8080#Proxy', enabled: true }, undefined),
    ).toBe(false);
    expect(
      shouldCheckSubscriptionNotification({ id: 's1', url: 'https://airport.example.com/sub', enabled: true }, undefined),
    ).toBe(true);

    const sampleText = [
      'http://user:pass@1.2.3.4:8080#Proxy',
      'https://airport.example.com/sub?token=abc',
      'mierus://u:p@m.example.com?port=19488#M1',
      'mieru://u:p@m2.example.com?port=19489#M2',
      'wg://priv@1.1.1.1:51820#WG1',
    ].join('\n');

    expect(extractNodeUrls(sampleText)).toEqual([
      'http://user:pass@1.2.3.4:8080#Proxy',
      'mierus://u:p@m.example.com?port=19488#M1',
      'mieru://u:p@m2.example.com?port=19489#M2',
      'wg://priv@1.1.1.1:51820#WG1',
    ]);
    expect(extractSubscriptionUrls(sampleText)).toEqual(['https://airport.example.com/sub?token=abc']);
  });
});
