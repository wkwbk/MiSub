import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import Card from '@/components/subscriptions/Card.vue';
import { createI18n } from '@/i18n/index.js';
import { clearSettingsCache, StorageFactory } from '../../functions/storage-adapter.js';
import { handleSubscriptionPatch } from '../../functions/modules/resource-crud-handler.js';
import { createMemoryD1 } from '../helpers/memory-d1.js';

const { mockApiGet, mockApiPost, mockApiPatch, mockShowToast } = vi.hoisted(() => ({
  mockApiGet: vi.fn(),
  mockApiPost: vi.fn(),
  mockApiPatch: vi.fn(),
  mockShowToast: vi.fn(),
}));

vi.mock('@/lib/http.js', () => ({
  api: {
    get: (...args) => mockApiGet(...args),
    post: (...args) => mockApiPost(...args),
    patch: (...args) => mockApiPatch(...args),
    put: vi.fn(),
    del: vi.fn(),
  },
  APIError: class MockAPIError extends Error {},
}));

vi.mock('@/stores/useToastStore.js', () => ({
  useToastStore: () => ({
    showToast: mockShowToast,
  }),
}));

function mountCard(misub, locale = 'zh-CN') {
  return mount(Card, {
    props: { misub },
    global: {
      plugins: [createI18n({ initialLocale: locale })],
      stubs: {
        Switch: { template: '<button class="switch-stub"></button>' },
      },
    },
  });
}

function makeSub(nodeCacheUpdatedAt, extra = {}) {
  return {
    id: 'sub-1',
    name: 'Test Airport',
    url: 'https://example.com/sub',
    enabled: true,
    nodeCount: 12,
    enableNodeCache: true,
    nodeCacheUpdatedAt,
    nodeCacheCount: 12,
    tags: [],
    ...extra,
  };
}

describe('protective node cache metadata & card display', () => {
  beforeEach(() => {
    clearSettingsCache();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 28, 15, 0, 0));
    mockApiGet.mockReset();
    mockApiPost.mockReset();
    mockApiPatch.mockReset();
    mockShowToast.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('D1StorageAdapter.getProtectiveCacheMetas returns only valid, non-expired, positive-count metadata', async () => {
    const db = createMemoryD1();
    const adapter = StorageFactory.createAdapter({ MISUB_DB: db });

    await adapter.put('node_cache_subscription_valid', {
      nodes: ['vless://11111111-1111-1111-1111-111111111111@1.1.1.1:443#A'],
      nodeCount: 15,
      updatedAt: '2026-11-28T06:00:00.000Z',
    });
    await adapter.put('node_cache_subscription_zero', {
      nodes: [],
      nodeCount: 0,
      updatedAt: '2026-11-28T06:00:00.000Z',
    });
    await adapter.put('node_cache_subscription_bad_date', {
      nodes: ['vless://11111111-1111-1111-1111-111111111111@1.1.1.1:443#B'],
      nodeCount: 2,
      updatedAt: 'not-a-date',
    });
    await adapter.putManyCacheEntries([
      {
        key: 'node_cache_subscription_expired',
        value: { nodes: ['ss://a@1.1.1.1:443#Old'], nodeCount: 1, updatedAt: '2026-11-20T00:00:00.000Z' },
        expiresAt: Date.now() - 1000,
      },
    ]);

    const metas = await adapter.getProtectiveCacheMetas([
      'node_cache_subscription_valid',
      'node_cache_subscription_zero',
      'node_cache_subscription_bad_date',
      'node_cache_subscription_expired',
      'node_cache_subscription_missing',
    ]);

    expect(metas.size).toBe(1);
    expect(metas.get('node_cache_subscription_valid')).toEqual({
      updatedAt: '2026-11-28T06:00:00.000Z',
      nodeCount: 15,
    });
  });

  it('handleSubscriptionPatch returns authoritative protective cache metadata across rename, url change, and toggle off', async () => {
    const db = createMemoryD1({
      subscriptions: [
        {
          id: 'sub-1',
          name: 'Airport A',
          url: 'https://a.example.com/sub',
          enabled: true,
          enableNodeCache: true,
          sortIndex: 0,
        },
      ],
    });
    const env = { MISUB_DB: db };
    const adapter = StorageFactory.createAdapter(env);
    await adapter.put('node_cache_subscription_sub-1', {
      nodes: ['vless://11111111-1111-1111-1111-111111111111@1.1.1.1:443#A'],
      nodeCount: 18,
      updatedAt: '2026-11-28T06:00:00.000Z',
    });

    const patchSub = (body) =>
      handleSubscriptionPatch(
        new Request('https://example.com/api/subscriptions/sub-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        env,
        'sub-1',
      );

    // 1. Unrelated PATCH keeps protective cache and returns authoritative metadata
    const renameRes = await patchSub({ name: 'Airport A Renamed', configVersion: 1 });
    expect(renameRes.status).toBe(200);
    const renamePayload = await renameRes.json();
    expect(renamePayload.data).toMatchObject({
      name: 'Airport A Renamed',
      enableNodeCache: true,
      nodeCacheUpdatedAt: '2026-11-28T06:00:00.000Z',
      nodeCacheCount: 18,
    });

    // 2. URL change invalidates protective cache and returns null metadata
    const urlRes = await patchSub({ url: 'https://a-new.example.com/sub', configVersion: 2 });
    expect(urlRes.status).toBe(200);
    const urlPayload = await urlRes.json();
    expect(urlPayload.data).toMatchObject({
      url: 'https://a-new.example.com/sub',
      enableNodeCache: true,
      nodeCacheUpdatedAt: null,
      nodeCacheCount: null,
    });

    // 3. Disabling enableNodeCache omits metadata fields from response
    const disableRes = await patchSub({ enableNodeCache: false, configVersion: 3 });
    expect(disableRes.status).toBe(200);
    const disablePayload = await disableRes.json();
    expect(disablePayload.data.enableNodeCache).toBe(false);
    expect(disablePayload.data).not.toHaveProperty('nodeCacheUpdatedAt');
    expect(disablePayload.data).not.toHaveProperty('nodeCacheCount');
  });

  it('does not render cache badge when enableNodeCache is disabled', () => {
    const wrapper = mountCard(makeSub('2026-11-28T01:00:00.000Z', { enableNodeCache: false }));
    expect(wrapper.find('[data-testid="subscription-node-cache-badge"]').exists()).toBe(false);
  });

  it('renders empty cache status in both zh-CN and en-US when no cache timestamp exists', () => {
    const zhWrapper = mountCard(makeSub(null, { nodeCacheCount: null }), 'zh-CN');
    const zhBadge = zhWrapper.get('[data-testid="subscription-node-cache-badge"]');
    expect(zhBadge.text()).toBe('暂无缓存');
    expect(zhBadge.classes()).toContain('text-fg-subtle');
    expect(zhBadge.attributes('title')).toContain('已开启保护性缓存');

    const enWrapper = mountCard(makeSub(null, { nodeCacheCount: null }), 'en-US');
    const enBadge = enWrapper.get('[data-testid="subscription-node-cache-badge"]');
    expect(enBadge.text()).toBe('No cache yet');
    expect(enBadge.classes()).toContain('text-fg-subtle');
    expect(enBadge.attributes('title')).toContain('Protective cache enabled');
  });

  it('renders fresh same-day cache time in header badge with emerald styling and tooltip node count', () => {
    const cacheTs = new Date(2026, 10, 28, 9, 5, 30).toISOString();
    const wrapper = mountCard(
      makeSub(cacheTs, {
        userInfo: { upload: 1024, download: 1024, total: 1024 * 1024 },
        nodeCacheCount: 24,
      }),
      'zh-CN',
    );

    const badge = wrapper.get('[data-testid="subscription-node-cache-badge"]');
    expect(badge.text()).toBe('09:05');
    expect(badge.classes()).toContain('text-emerald-600');
    expect(badge.attributes('title')).toContain('保护缓存');
    expect(badge.attributes('title')).toContain('2026-11-28 09:05:30');
    expect(badge.attributes('title')).toContain('新鲜缓存');
    expect(badge.attributes('title')).toContain('已缓存 24 个节点');
  });

  it('renders stale relative and date formats (>= 24h) in header badge with amber styling across locales', () => {
    const yesterdayTs = new Date(2026, 10, 27, 8, 30, 0).toISOString();
    const yesterdayWrapper = mountCard(makeSub(yesterdayTs), 'zh-CN');
    const yesterdayBadge = yesterdayWrapper.get('[data-testid="subscription-node-cache-badge"]');
    expect(yesterdayBadge.text()).toBe('昨天 08:30');
    expect(yesterdayBadge.classes()).toContain('text-amber-600');
    expect(yesterdayBadge.attributes('title')).toContain('超过 24 小时');

    const threeDaysAgoTs = new Date(2026, 10, 25, 11, 45, 0).toISOString();
    const enWrapper = mountCard(makeSub(threeDaysAgoTs, { nodeCacheCount: 8 }), 'en-US');
    const enBadge = enWrapper.get('[data-testid="subscription-node-cache-badge"]');
    expect(enBadge.text()).toBe('3 days ago 11:45');
    expect(enBadge.classes()).toContain('text-amber-600');
    expect(enBadge.attributes('title')).toContain('Node cache');
    expect(enBadge.attributes('title')).toContain('Over 24h');
    expect(enBadge.attributes('title')).toContain('8 cached nodes');

    const olderSameYearTs = new Date(2026, 9, 10, 7, 15, 0).toISOString();
    const olderWrapper = mountCard(makeSub(olderSameYearTs), 'zh-CN');
    expect(olderWrapper.get('[data-testid="subscription-node-cache-badge"]').text()).toBe('10-10 07:15');
  });

  it('useDataStore strips ephemeral cache fields from outbound payloads and applies server response directly', async () => {
    setActivePinia(createPinia());
    const { useDataStore } = await import('@/stores/useDataStore.js');
    const store = useDataStore();

    store.hydrateFromData({
      misubs: [
        {
          id: 'sub-1',
          name: 'Airport A',
          url: 'https://a.example.com/sub',
          enabled: true,
          enableNodeCache: true,
          nodeCacheUpdatedAt: '2026-11-28T06:00:00.000Z',
          nodeCacheCount: 18,
          configVersion: 1,
        },
      ],
      profiles: [],
      ruleTemplates: [],
      config: {},
    });

    mockApiPatch.mockResolvedValueOnce({
      success: true,
      data: {
        id: 'sub-1',
        name: 'Airport A Renamed',
        url: 'https://a.example.com/sub',
        enabled: true,
        enableNodeCache: true,
        nodeCacheUpdatedAt: '2026-11-28T06:00:00.000Z',
        nodeCacheCount: 18,
        configVersion: 2,
      },
    });

    const res = await store.updateSubscriptionRecord(
      'sub-1',
      {
        name: 'Airport A Renamed',
        nodeCacheUpdatedAt: '2026-11-28T06:00:00.000Z',
        nodeCacheCount: 18,
      },
      { expectedConfigVersion: 1 },
    );

    expect(res.ok).toBe(true);
    expect(mockApiPatch).toHaveBeenCalledTimes(1);
    expect(mockApiPatch.mock.calls[0][1]).not.toHaveProperty('nodeCacheUpdatedAt');
    expect(mockApiPatch.mock.calls[0][1]).not.toHaveProperty('nodeCacheCount');
    expect(store.subscriptions[0].nodeCacheUpdatedAt).toBe('2026-11-28T06:00:00.000Z');
    expect(store.subscriptions[0].nodeCacheCount).toBe(18);
  });

  it('renders lastUpdate with relative time and full-datetime tooltip even when protective cache is disabled', () => {
    const updatedTs = new Date(2026, 10, 28, 9, 5, 30).toISOString();
    const zhWrapper = mountCard(makeSub(null, { enableNodeCache: false, lastUpdate: updatedTs }), 'zh-CN');
    expect(zhWrapper.find('[data-testid="subscription-node-cache-badge"]').exists()).toBe(false);

    const zhEl = zhWrapper.get('[data-testid="subscription-last-update"]');
    expect(zhEl.text()).toBe('09:05');
    expect(zhEl.attributes('title')).toBe('最近更新 · 2026-11-28 09:05:30');

    const threeDaysAgoTs = new Date(2026, 10, 25, 11, 45, 0).toISOString();
    const enWrapper = mountCard(makeSub(null, { enableNodeCache: false, lastUpdate: threeDaysAgoTs }), 'en-US');
    const enEl = enWrapper.get('[data-testid="subscription-last-update"]');
    expect(enEl.text()).toBe('3 days ago 11:45');
    expect(enEl.attributes('title')).toBe('Last updated · 2026-11-25 11:45:00');
  });

  it('hides lastUpdate when absent, null, or invalid, and displays both lastUpdate and cache badge cleanly together', () => {
    expect(mountCard(makeSub(null, { enableNodeCache: false, lastUpdate: undefined })).find('[data-testid="subscription-last-update"]').exists()).toBe(false);
    expect(mountCard(makeSub(null, { enableNodeCache: false, lastUpdate: null })).find('[data-testid="subscription-last-update"]').exists()).toBe(false);
    expect(mountCard(makeSub(null, { enableNodeCache: false, lastUpdate: 'invalid-date' })).find('[data-testid="subscription-last-update"]').exists()).toBe(false);

    const cacheTs = new Date(2026, 10, 27, 8, 30, 0).toISOString();
    const updatedTs = new Date(2026, 10, 28, 10, 15, 0).toISOString();
    const bothWrapper = mountCard(makeSub(cacheTs, { enableNodeCache: true, lastUpdate: updatedTs }), 'zh-CN');

    expect(bothWrapper.get('[data-testid="subscription-last-update"]').text()).toBe('10:15');
    expect(bothWrapper.get('[data-testid="subscription-node-cache-badge"]').text()).toBe('昨天 08:30');
  });
});
