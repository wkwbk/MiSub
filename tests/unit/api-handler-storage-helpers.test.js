import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getAllSubscriptions = vi.fn();
const getRemoteSubscriptions = vi.fn();
const getAllProfiles = vi.fn();
const get = vi.fn();
const put = vi.fn();
const getProtectiveCacheMetas = vi.fn();
const syncAllSubscriptions = vi.fn();
const syncAllProfiles = vi.fn();
const createAdapter = vi.fn();
const clearAllNodeCaches = vi.fn();

vi.mock('../../functions/storage-adapter.js', () => ({
  StorageFactory: {
    createAdapter: (...args) => createAdapter(...args),
  },
  STORAGE_TYPES: {
    D1: 'd1',
  },
}));

vi.mock('../../functions/modules/utils.js', () => ({
  getCookieSecret: vi.fn(),
  getAdminPassword: vi.fn(),
  normalizeLoginPath: (p) =>
    typeof p === 'string' && p.trim().replace(/^\/+/, '') ? `/${p.trim().replace(/^\/+/, '')}` : '/login',
  createJsonResponse: (data, status = 200) => new Response(JSON.stringify(data), { status }),
  createErrorResponse: (data, status = 500) => new Response(JSON.stringify({ error: String(data) }), { status }),
  JSON_BODY_LIMITS: {
    auth: 16 * 1024,
    small: 128 * 1024,
    normal: 1024 * 1024,
    large: 5 * 1024 * 1024,
  },
  readJsonWithLimit: async (request) => request.json(),
}));

vi.mock('../../functions/modules/auth-middleware.js', () => ({
  authMiddleware: vi.fn(),
  handleLogin: vi.fn(),
  handleLogout: vi.fn(),
  createUnauthorizedResponse: vi.fn(),
}));

vi.mock('../../functions/modules/notifications.js', () => ({
  sendTgNotification: vi.fn(),
  checkAndNotify: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../functions/services/node-cache-service.js', () => ({
  clearAllNodeCaches: (...args) => clearAllNodeCaches(...args),
}));

describe('api-handler storage helper usage', () => {
  let infoSpy;

  beforeEach(() => {
    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

    getAllSubscriptions.mockReset();
    getRemoteSubscriptions.mockReset();
    getAllProfiles.mockReset();
    get.mockReset();
    put.mockReset();
    getProtectiveCacheMetas.mockReset();
    syncAllSubscriptions.mockReset();
    syncAllProfiles.mockReset();
    createAdapter.mockReset();
    clearAllNodeCaches.mockReset();

    clearAllNodeCaches.mockResolvedValue({ cleared: 0, failed: 0, skipped: 0 });
    getProtectiveCacheMetas.mockResolvedValue(new Map());
    createAdapter.mockReturnValue({
      getAllSubscriptions,
      getRemoteSubscriptions,
      getAllProfiles,
      get,
      put,
      getProtectiveCacheMetas,
      syncAllSubscriptions,
      syncAllProfiles,
    });
    get.mockResolvedValue(null);
    syncAllSubscriptions.mockResolvedValue(true);
    syncAllProfiles.mockResolvedValue(true);
  });

  afterEach(() => {
    infoSpy?.mockRestore();
  });

  it('handleDataRequest loads fresh subscriptions, profiles, and settings without legacy revision hashes', async () => {
    const { handleDataRequest } = await import('../../functions/modules/api-handler.js');

    getAllSubscriptions.mockResolvedValue([{ id: 'sub-1', name: 'Sub One', url: 'https://a.example.com' }]);
    getAllProfiles.mockResolvedValue([
      { id: 'profile-1', name: 'Profile One', linkId: 'p_existing123456', subscriptions: [], manualNodes: [] },
    ]);

    const response = await handleDataRequest({ MISUB_DB: {} });
    const payload = await response.json();

    expect(getAllSubscriptions).toHaveBeenCalledWith({ fresh: true });
    expect(getAllProfiles).toHaveBeenCalledWith({ fresh: true });
    expect(get).toHaveBeenCalledWith('main', 'json', { fresh: true });
    expect(payload.misubs).toHaveLength(1);
    expect(payload.profiles).toHaveLength(1);
    expect(payload).not.toHaveProperty('dataRevision');
  });

  it('handleSettingsSave preserves protective caches for subscriptions with node cache enabled', async () => {
    const { handleSettingsSave } = await import('../../functions/modules/api-handler.js');

    getRemoteSubscriptions.mockResolvedValue([
      {
        id: 'sub-enabled',
        name: 'Enabled',
        url: 'https://a.example.com/sub',
        enableNodeCache: true,
      },
      {
        id: 'sub-disabled',
        name: 'Disabled',
        url: 'https://b.example.com/sub',
        enableNodeCache: false,
      },
    ]);
    get.mockResolvedValue({});
    put.mockResolvedValue(true);

    const request = {
      headers: new Headers(),
      async json() {
        return { FileName: 'MiSub' };
      },
    };

    const response = await handleSettingsSave(request, { MISUB_DB: {} });

    expect(response.status).toBe(200);
    expect(getRemoteSubscriptions).toHaveBeenCalledWith({ fresh: true });
    expect(clearAllNodeCaches).toHaveBeenCalledWith(expect.any(Object), {
      preserveKeys: ['node_cache_subscription_sub-enabled'],
    });
  });

  it('handleSettingsSave skips node cache clearing for preferences-only saves', async () => {
    const { handleSettingsSave } = await import('../../functions/modules/api-handler.js');

    get.mockResolvedValue({});
    put.mockResolvedValue(true);

    const request = {
      headers: new Headers({ 'x-misub-save-scope': 'preferences' }),
      async json() {
        return { dismissedHealthItemIds: ['item-1'] };
      },
    };

    const response = await handleSettingsSave(request, { MISUB_DB: {} });

    expect(response.status).toBe(200);
    expect(clearAllNodeCaches).not.toHaveBeenCalled();
  });

  it('handleDataRequest skips getProtectiveCacheMetas when no subscription enables protective cache', async () => {
    const { handleDataRequest } = await import('../../functions/modules/api-handler.js');

    getAllSubscriptions.mockResolvedValue([
      { id: 'sub-disabled', name: 'Disabled', url: 'https://a.example.com/sub', enableNodeCache: false },
      { id: 'node-manual', name: 'Manual', url: 'vless://11111111-1111-1111-1111-111111111111@1.2.3.4:443#HK', enableNodeCache: true },
    ]);
    getAllProfiles.mockResolvedValue([]);

    const response = await handleDataRequest({ MISUB_DB: {} });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(getProtectiveCacheMetas).not.toHaveBeenCalled();
    expect(payload.misubs[0]).not.toHaveProperty('nodeCacheUpdatedAt');
    expect(payload.misubs[1]).not.toHaveProperty('nodeCacheUpdatedAt');
  });

  it('handleDataRequest batches getProtectiveCacheMetas once and enriches only enabled HTTP subscriptions', async () => {
    const { handleDataRequest } = await import('../../functions/modules/api-handler.js');
    getProtectiveCacheMetas.mockResolvedValue(
      new Map([
        [
          'node_cache_subscription_sub-cached',
          { updatedAt: '2026-11-28T08:15:00.000Z', nodeCount: 42 },
        ],
      ]),
    );

    getAllSubscriptions.mockResolvedValue([
      { id: 'sub-cached', name: 'Cached Sub', url: 'https://a.example.com/sub', enableNodeCache: true },
      { id: 'sub-empty-cache', name: 'Empty Cache Sub', url: 'https://b.example.com/sub', enableNodeCache: true },
      { id: 'sub-disabled', name: 'Disabled Cache Sub', url: 'https://c.example.com/sub', enableNodeCache: false },
      {
        id: 'node-manual',
        name: 'Manual Node',
        url: 'vless://11111111-1111-1111-1111-111111111111@1.2.3.4:443#HK',
        enableNodeCache: true,
      },
    ]);
    getAllProfiles.mockResolvedValue([]);

    const response = await handleDataRequest({ MISUB_DB: {} });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(getProtectiveCacheMetas).toHaveBeenCalledTimes(1);
    expect(getProtectiveCacheMetas).toHaveBeenCalledWith([
      'node_cache_subscription_sub-cached',
      'node_cache_subscription_sub-empty-cache',
    ]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(payload.misubs[0]).toMatchObject({
      id: 'sub-cached',
      nodeCacheUpdatedAt: '2026-11-28T08:15:00.000Z',
      nodeCacheCount: 42,
    });
    expect(payload.misubs[1]).toMatchObject({
      id: 'sub-empty-cache',
      nodeCacheUpdatedAt: null,
      nodeCacheCount: null,
    });
    expect(payload.misubs[2]).not.toHaveProperty('nodeCacheUpdatedAt');
    expect(payload.misubs[2]).not.toHaveProperty('nodeCacheCount');
    expect(payload.misubs[3]).not.toHaveProperty('nodeCacheUpdatedAt');
    expect(payload.misubs[3]).not.toHaveProperty('nodeCacheCount');
  });
});
