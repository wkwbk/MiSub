import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getAllSubscriptions = vi.fn();
const get = vi.fn();
const putAllSubscriptions = vi.fn();
const createAdapter = vi.fn();

vi.mock('../../functions/storage-adapter.js', () => ({
  StorageFactory: {
    createAdapter: (...args) => createAdapter(...args),
  },
}));

vi.mock('../../functions/services/notification-service.js', () => ({
  sendTgNotification: vi.fn().mockResolvedValue(false),
  sendEnhancedTgNotification: vi.fn().mockResolvedValue(false),
  tgEscape: (value) => value,
}));

describe('notifications cron storage helper usage', () => {
  let infoSpy;

  beforeEach(() => {
    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

    getAllSubscriptions.mockReset();
    get.mockReset();
    putAllSubscriptions.mockReset();
    createAdapter.mockReset();
    createAdapter.mockReturnValue({
      type: 'd1',
      getAllSubscriptions,
      get,
      putAllSubscriptions,
    });
    get.mockImplementation(async (key) => {
      if (key === 'main') {
        return {};
      }
      return null;
    });
    putAllSubscriptions.mockResolvedValue(true);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => ({
        ok: true,
        headers: {
          get(name) {
            return String(name).toLowerCase() === 'subscription-userinfo' ? 'upload=1; download=2; total=10' : null;
          },
        },
        async text() {
          return 'ss://node-one\nvmess://node-two';
        },
      })),
    );
  });

  afterEach(() => {
    infoSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it('handleCronTrigger prefers row-level subscription helpers for D1 storage', async () => {
    const { handleCronTrigger } = await import('../../functions/modules/notifications.js');

    getAllSubscriptions.mockResolvedValue([
      {
        id: 'sub-1',
        name: 'Sub One',
        url: 'https://sub.example.com',
        enabled: true,
      },
    ]);

    const response = await handleCronTrigger({});
    const payload = await response.json();

    expect(payload.summary).toMatchObject({
      total: 1,
      updated: 1,
      failed: 0,
      changes: true,
    });
    expect(getAllSubscriptions).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('main');
    expect(get).not.toHaveBeenCalledWith('subscriptions');
    expect(putAllSubscriptions).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'sub-1',
        nodeCount: 2,
        userInfo: {
          upload: 1,
          download: 2,
          total: 10,
        },
      }),
    ]);
    expect(infoSpy).toHaveBeenCalledWith('[Cron] Starting parallel update for 1 subscriptions');
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringMatching(/^\[Cron\] Completed in \d+ms:$/),
      expect.objectContaining({
        total: 1,
        updated: 1,
        failed: 0,
        changes: true,
      }),
    );
  });

  it('skips manual HTTP proxy nodes, sends custom UA/headers, parses YAML proxy-providers, ignores 127.0.0.1 pseudo-nodes, and preserves enableNodeCache', async () => {
    const { handleCronTrigger } = await import('../../functions/modules/notifications.js');

    getAllSubscriptions.mockResolvedValue([
      {
        id: 'manual-http',
        name: 'Manual HTTP Proxy',
        url: 'http://198.51.100.2:8080',
        isManualNode: true,
        enabled: true,
      },
      {
        id: 'sub-yaml',
        name: 'YAML Providers Sub',
        url: 'https://yaml.example.com/sub',
        enabled: true,
        customUserAgent: 'CustomUA/9.9',
        customHeaders: { 'x-hwid': 'hw-cron-01' },
      },
      {
        id: 'sub-pseudo-cached',
        name: 'Pseudo Drop Cached',
        url: 'https://pseudo.example.com/sub',
        enabled: true,
        enableNodeCache: true,
        nodeCount: 20,
      },
    ]);

    const fetchMock = vi.fn().mockImplementation(async (requestInput) => {
      const requestUrl = typeof requestInput === 'string' ? requestInput : requestInput.url;
      if (String(requestUrl).includes('yaml.example.com')) {
        return {
          ok: true,
          headers: { get: () => null },
          async text() {
            return `proxy-providers:
  inline-group:
    type: inline
    payload:
      - name: HK-1
        type: trojan
        server: hk.example.com
        port: 443
        password: pass
      - name: Pseudo
        type: trojan
        server: 127.0.0.1
        port: 443
        password: none`;
          },
        };
      }
      return {
        ok: true,
        headers: { get: () => null },
        async text() {
          return 'trojan://00000000-0000-0000-0000-000000000000@127.0.0.1:443#%E5%89%A9%E4%BD%99%E6%B5%81%E9%87%8F';
        },
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await handleCronTrigger({});
    const payload = await response.json();

    expect(payload.summary.total).toBe(2);
    const callUrl = (arg) => (typeof arg === 'string' ? arg : arg?.url || '');
    expect(fetchMock.mock.calls.every(([req]) => !callUrl(req).includes('198.51.100.2'))).toBe(true);

    const yamlCall = fetchMock.mock.calls.find(([req]) => callUrl(req).includes('yaml.example.com'));
    const yamlCallHeaders = new Headers(
      yamlCall[0] instanceof Request ? yamlCall[0].headers : yamlCall[1]?.headers,
    );
    expect(yamlCallHeaders.get('user-agent')).toBe('CustomUA/9.9');
    expect(yamlCallHeaders.get('x-hwid')).toBe('hw-cron-01');

    const saved = putAllSubscriptions.mock.calls[0][0];
    expect(saved.find((s) => s.id === 'sub-yaml')?.nodeCount).toBe(1);
    expect(saved.find((s) => s.id === 'sub-pseudo-cached')?.nodeCount).toBe(20);
  });
});
