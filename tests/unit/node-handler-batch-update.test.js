import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleBatchUpdateNodesRequest,
  handleNodeCountRequest,
} from '../../functions/modules/handlers/node-handler.js';
import { createMemoryD1 } from '../helpers/memory-d1.js';
import { StorageFactory } from '../../functions/storage-adapter.js';

const makeEnv = (subscriptions) => ({
  MISUB_DB: createMemoryD1({
    subscriptions: subscriptions,
  }),
});

describe('handleBatchUpdateNodesRequest', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('批量刷新应使用订阅源 customUserAgent 拉取节点', async () => {
    const subscriptions = [
      {
        id: 'sub-1',
        name: '机场',
        url: 'http://example.com/link/token',
        customUserAgent: 'clash-verge/v2.4.3',
        enabled: true,
      },
    ];
    const clashYaml = `proxies:\n  - name: HK 1\n    type: trojan\n    server: example.com\n    port: 443\n    password: pass\n`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (request) => {
        const ua = request.headers.get('user-agent');
        if (ua === 'clash-verge/v2.4.3') {
          return new Response(clashYaml, { status: 200 });
        }
        return new Response('<html>504 Gateway Time-out</html>', { status: 504 });
      }),
    );

    const req = new Request('http://local/api/batch_update_nodes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionIds: ['sub-1'] }),
    });
    const res = await handleBatchUpdateNodesRequest(req, makeEnv(subscriptions));
    const data = await res.json();

    expect(data.success).toBe(true);
    expect(data.results[0].success).toBe(true);
    expect(data.results[0].nodeCount).toBe(1);
    expect(globalThis.fetch).toHaveBeenCalled();
  });

  it('批量刷新使用 Fetch Proxy 时应通过 ua 参数传递有效 UA', async () => {
    const subscriptions = [
      {
        id: 'sub-1',
        name: '机场',
        url: 'http://example.com/link/token?clash=2',
        fetchProxy: 'https://fetchproxy.example/api?url=',
        enabled: true,
      },
    ];
    const clashYaml = `proxies:\n  - name: HK 1\n    type: trojan\n    server: example.com\n    port: 443\n    password: pass\n`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (request) => {
        const requestUrl = new URL(request.url);
        if (requestUrl.searchParams.get('ua') === 'clash-verge/v2.4.3') {
          return new Response(clashYaml, { status: 200 });
        }
        return new Response('<html>504 Gateway Time-out</html>', { status: 504 });
      }),
    );

    const req = new Request('http://local/api/batch_update_nodes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionIds: ['sub-1'] }),
    });
    const res = await handleBatchUpdateNodesRequest(req, makeEnv(subscriptions));
    const data = await res.json();
    const calledUrl = new URL(globalThis.fetch.mock.calls[0][0].url);

    expect(data.success).toBe(true);
    expect(data.results[0].success).toBe(true);
    expect(data.results[0].nodeCount).toBe(1);
    expect(calledUrl.searchParams.get('ua')).toBe('clash-verge/v2.4.3');
    expect(calledUrl.searchParams.get('url')).toBe('http://example.com/link/token?clash=2');
  });

  it('批量刷新使用 Fetch Proxy 时 customUserAgent 应优先于 URL 推断 UA', async () => {
    const subscriptions = [
      {
        id: 'sub-1',
        name: '机场',
        url: 'http://example.com/link/token?clash=2',
        fetchProxy: 'https://fetchproxy.example/api?url=',
        customUserAgent: 'Custom-UA/1.0',
        enabled: true,
      },
    ];
    const clashYaml = `proxies:\n  - name: HK 1\n    type: trojan\n    server: example.com\n    port: 443\n    password: pass\n`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (request) => {
        const requestUrl = new URL(request.url);
        if (requestUrl.searchParams.get('ua') === 'Custom-UA/1.0') {
          return new Response(clashYaml, { status: 200 });
        }
        return new Response('<html>504 Gateway Time-out</html>', { status: 504 });
      }),
    );

    const req = new Request('http://local/api/batch_update_nodes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionIds: ['sub-1'] }),
    });
    const res = await handleBatchUpdateNodesRequest(req, makeEnv(subscriptions));
    const data = await res.json();
    const calledUrl = new URL(globalThis.fetch.mock.calls[0][0].url);

    expect(data.results[0].success).toBe(true);
    expect(data.results[0].nodeCount).toBe(1);
    expect(calledUrl.searchParams.get('ua')).toBe('Custom-UA/1.0');
  });

  it('批量刷新遇到空白 customUserAgent 时应回退到 URL 推断 UA', async () => {
    const subscriptions = [
      {
        id: 'sub-1',
        name: '机场',
        url: 'http://example.com/link/token?clash=2',
        customUserAgent: '   ',
        enabled: true,
      },
    ];
    const clashYaml = `proxies:\n  - name: HK 1\n    type: trojan\n    server: example.com\n    port: 443\n    password: pass\n`;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (request) => {
        const ua = request.headers.get('user-agent');
        if (ua === 'clash-verge/v2.4.3') {
          return new Response(clashYaml, { status: 200 });
        }
        return new Response('<html>504 Gateway Time-out</html>', { status: 504 });
      }),
    );

    const req = new Request('http://local/api/batch_update_nodes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionIds: ['sub-1'] }),
    });
    const res = await handleBatchUpdateNodesRequest(req, makeEnv(subscriptions));
    const data = await res.json();

    expect(data.results[0].success).toBe(true);
    expect(data.results[0].nodeCount).toBe(1);
  });

  it('批量刷新遇到 HTTP 200 空响应时，开启保护缓存保留旧 nodeCount/userInfo，未开启时清零', async () => {
    const cachedUserInfo = { upload: 1, download: 2, total: 100 };
    const subscriptions = [
      {
        id: 'sub-protected',
        name: '保护机场',
        url: 'https://protected.example.com/sub',
        enabled: true,
        enableNodeCache: true,
        nodeCount: 25,
        userInfo: cachedUserInfo,
      },
      {
        id: 'sub-unprotected',
        name: '普通机场',
        url: 'https://unprotected.example.com/sub',
        enabled: true,
        enableNodeCache: false,
        nodeCount: 25,
        userInfo: cachedUserInfo,
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 200 })),
    );

    const env = makeEnv(subscriptions);
    const req = new Request('http://local/api/batch_update_nodes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionIds: ['sub-protected', 'sub-unprotected'] }),
    });
    const res = await handleBatchUpdateNodesRequest(req, env);
    const data = await res.json();

    expect(data.success).toBe(true);
    expect(data.summary.failedUpdates).toBe(2);
    expect(data.results[0].success).toBe(false);
    expect(data.results[1].success).toBe(false);

    const adapter = StorageFactory.createAdapter(env);
    const savedSubs = await adapter.getAllSubscriptions({ fresh: true });
    const protectedSub = savedSubs.find((s) => s.id === 'sub-protected');
    const unprotectedSub = savedSubs.find((s) => s.id === 'sub-unprotected');

    expect(protectedSub?.nodeCount).toBe(25);
    expect(protectedSub?.userInfo).toEqual(cachedUserInfo);
    expect(protectedSub?.lastError).toBeTruthy();
    expect(protectedSub?.lastUpdate).toBeTruthy();

    expect(unprotectedSub?.nodeCount).toBe(0);
    expect(unprotectedSub?.userInfo).toBeNull();
    expect(unprotectedSub?.lastError).toBeTruthy();
  });

  it('批量刷新与单条刷新遇到仅含 127.0.0.1 伪节点时不得覆盖保护缓存', async () => {
    const pseudoOnlyBody = 'trojan://00000000-0000-0000-0000-000000000000@127.0.0.1:443#%E5%89%A9%E4%BD%99%E6%B5%81%E9%87%8F';
    const cachedUserInfo = { upload: 10, download: 20, total: 500 };
    const subscriptions = [
      {
        id: 'sub-pseudo',
        name: '伪节点机场',
        url: 'https://pseudo.example.com/sub',
        enabled: true,
        enableNodeCache: true,
        nodeCount: 18,
        userInfo: cachedUserInfo,
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(pseudoOnlyBody, { status: 200 })),
    );

    const env = makeEnv(subscriptions);
    const batchRes = await handleBatchUpdateNodesRequest(
      new Request('http://local/api/batch_update_nodes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subscriptionIds: ['sub-pseudo'] }),
      }),
      env,
    );
    const batchData = await batchRes.json();
    expect(batchData.results[0].success).toBe(false);

    const singleRes = await handleNodeCountRequest(
      new Request('http://local/api/node_count', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://pseudo.example.com/sub',
          subscriptionId: 'sub-pseudo',
          persist: true,
        }),
      }),
      env,
    );
    const singleData = await singleRes.json();
    expect(singleData.success).toBe(false);

    const adapter = StorageFactory.createAdapter(env);
    const savedSub = (await adapter.getAllSubscriptions({ fresh: true })).find((s) => s.id === 'sub-pseudo');
    expect(savedSub?.nodeCount).toBe(18);
    expect(savedSub?.userInfo).toEqual(cachedUserInfo);
  });

  it('回退按行统计路径同样应拒绝 127.0.0.1 伪节点', async () => {
    // 使用无效的 AES-GCM / SSR 等在 parseNodeList 可能无法提取或降级统计时的整行伪节点文本
    const fallbackPseudoBody = Buffer.from(
      'ss://method@127.0.0.1:443#%E5%89%A9%E4%BD%99%E6%B5%81%E9%87%8F\nvless://00000000-0000-0000-0000-000000000000@localhost:443#%E5%88%B0%E6%9C%9F',
      'utf8',
    ).toString('base64');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(fallbackPseudoBody, { status: 200 })),
    );

    const env = makeEnv([
      {
        id: 'sub-fallback-pseudo',
        name: '回退伪节点测试',
        url: 'https://fallback-pseudo.example.com/sub',
        enabled: true,
        enableNodeCache: true,
        nodeCount: 15,
      },
    ]);

    const res = await handleBatchUpdateNodesRequest(
      new Request('http://local/api/batch_update_nodes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subscriptionIds: ['sub-fallback-pseudo'] }),
      }),
      env,
    );
    const data = await res.json();
    expect(data.results[0].success).toBe(false);
    expect(data.results[0].nodeCount).toBe(0);
  });
});
