import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { utf8ToBase64, base64ToUtf8 } from '@misub/core/utils/base64.js';
import { useDataStore } from '@/stores/useDataStore.js';
import { useToastStore } from '@/stores/useToastStore.js';
import { useBulkImportLogic } from '@/composables/useBulkImportLogic.js';
import {
  hasExplicitNodeName,
  normalizeNodeUrlIdentity,
  reconcileImportedManualNodes,
} from '@/composables/manual-nodes/node-identity.js';
import { handleApiRequest } from '../../functions/modules/api-router.js';
import { createSignedToken, getSessionSigningSecret } from '../../functions/modules/auth-middleware.js';
import { COOKIE_NAME } from '../../functions/modules/config.js';
import { createMemoryD1 } from '../helpers/memory-d1.js';

const { apiPostMock } = vi.hoisted(() => ({
  apiPostMock: vi.fn(),
}));

vi.mock('@/lib/http.js', async () => {
  const actual = await vi.importActual('@/lib/http.js');
  return {
    ...actual,
    api: {
      get: vi.fn(),
      post: (...args) => apiPostMock(...args),
      patch: vi.fn(),
      del: vi.fn(),
    },
  };
});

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

function makeAuthedRequest(path, cookie, { method = 'POST', body } = {}) {
  const rawBody = body === undefined ? undefined : JSON.stringify(body);
  return {
    url: `https://panel.example${path}`,
    method,
    headers: {
      Cookie: cookie,
      Origin: 'https://panel.example',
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

function makeVmessUrl(ps) {
  return `vmess://${utf8ToBase64(
    JSON.stringify({
      v: '2',
      ps,
      add: 'vmess-rename.example.com',
      port: '443',
      id: '22222222-2222-2222-2222-222222222222',
      aid: '0',
      net: 'ws',
      type: 'none',
      host: 'vmess-rename.example.com',
      path: '/ws',
      tls: 'tls',
    }),
  )}`;
}

describe('bulk import rename-in-place & batch rename API', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    apiPostMock.mockReset();
  });

  it('matches canonical node identity while ignoring remark/ps differences and avoiding unintended renames', () => {
    const existing = [
      {
        id: 'n-vless',
        name: 'Old VLESS',
        url: 'vless://11111111-1111-1111-1111-111111111111@hk.example.com:443?security=tls&sni=hk.example.com#Old%20VLESS',
        enabled: true,
        tags: ['HK'],
      },
      {
        id: 'n-vmess',
        name: 'Old VMess',
        url: makeVmessUrl('Old VMess'),
        enabled: true,
        tags: ['US'],
      },
      {
        id: 'n-ss-nameless',
        name: 'Keep My Custom Name',
        url: 'ss://existing@ss.example.com:8388',
        enabled: true,
        tags: [],
      },
    ];

    const incoming = [
      // Exact duplicate URL -> skip
      {
        url: 'vless://11111111-1111-1111-1111-111111111111@hk.example.com:443?security=tls&sni=hk.example.com#Old%20VLESS',
        name: 'Old VLESS',
        hasExplicitName: true,
        item: {
          url: 'vless://11111111-1111-1111-1111-111111111111@hk.example.com:443?security=tls&sni=hk.example.com#Old%20VLESS',
          name: 'Old VLESS',
        },
      },
      // Same vmess node with new ps -> rename in place
      {
        url: makeVmessUrl('Renamed VMess'),
        name: 'Renamed VMess',
        hasExplicitName: true,
        item: { url: makeVmessUrl('Renamed VMess'), name: 'Renamed VMess' },
      },
      // Same ss node WITHOUT explicit #fragment -> skip, do NOT overwrite existing custom name
      {
        url: 'ss://existing@ss.example.com:8388',
        name: undefined,
        hasExplicitName: false,
        item: { url: 'ss://existing@ss.example.com:8388', name: 'ss.example.com' },
      },
      // Brand new node -> add
      {
        url: 'trojan://pwd@new.example.com:443#New%20Trojan',
        name: 'New Trojan',
        hasExplicitName: true,
        item: { url: 'trojan://pwd@new.example.com:443#New%20Trojan', name: 'New Trojan' },
      },
    ];

    expect(normalizeNodeUrlIdentity(existing[0].url)).toBe(
      normalizeNodeUrlIdentity(
        'vless://11111111-1111-1111-1111-111111111111@hk.example.com:443?sni=hk.example.com&security=tls#New%20Name',
      ),
    );
    expect(hasExplicitNodeName('ss://existing@ss.example.com:8388')).toBe(false);
    expect(hasExplicitNodeName('ss://existing@ss.example.com:8388#Named')).toBe(true);

    const res = reconcileImportedManualNodes(existing, incoming);
    expect(res.duplicateCount).toBe(2);
    expect(res.newItems).toHaveLength(1);
    expect(res.newItems[0].name).toBe('New Trojan');
    expect(res.renameUpdates).toHaveLength(1);
    expect(res.renameUpdates[0].id).toBe('n-vmess');
    expect(res.renameUpdates[0].name).toBe('Renamed VMess');
    const decoded = JSON.parse(base64ToUtf8(res.renameUpdates[0].url.replace('vmess://', '')));
    expect(decoded.ps).toBe('Renamed VMess');
  });

  it('updates matching nodes in-place during useBulkImportLogic while adding new nodes and preserving tags', async () => {
    const dataStore = useDataStore();
    const toastStore = useToastStore();

    dataStore.subscriptions = [
      {
        id: 'n1',
        name: 'Old HK',
        url: 'vless://11111111-1111-1111-1111-111111111111@hk.example.com:443?security=tls#Old%20HK',
        enabled: true,
        tags: ['KeepTag'],
      },
      {
        id: 'n2',
        name: 'Same Name',
        url: 'trojan://secret@same.example.com:443#Same%20Name',
        enabled: true,
        tags: ['SG'],
      },
    ];

    const addedNodes = [];
    const renamedCalls = [];
    const bulkImport = useBulkImportLogic({
      addSubscriptionsFromBulk: vi.fn(),
      addNodesFromBulk: (nodes) => {
        addedNodes.push(...nodes);
        nodes.forEach((n) => dataStore.addSubscription(n));
      },
      batchRenameNodes: async (updates) => {
        renamedCalls.push(updates);
        for (const u of updates) {
          const target = dataStore.subscriptions.find((item) => item.id === u.id);
          if (target) {
            target.name = u.name;
            target.url = u.url;
          }
        }
        return { ok: true, data: updates };
      },
    });

    const importText = [
      'vless://11111111-1111-1111-1111-111111111111@hk.example.com:443?security=tls#香港 01 - 新名',
      'trojan://secret@same.example.com:443#Same%20Name',
      'trojan://brandnew@jp.example.com:443#Japan%20New',
    ].join('\n');

    const ok = await bulkImport.handleBulkImport(importText, ['NewTag']);
    expect(ok).toBe(true);
    expect(addedNodes).toHaveLength(1);
    expect(addedNodes[0].name).toBe('Japan New');
    expect(renamedCalls).toHaveLength(1);
    expect(renamedCalls[0]).toEqual([
      {
        id: 'n1',
        name: '香港 01 - 新名',
        url: `vless://11111111-1111-1111-1111-111111111111@hk.example.com:443?security=tls#${encodeURIComponent(
          '香港 01 - 新名',
        )}`,
      },
    ]);
    // Preserves existing node id and tags
    const updatedNode = dataStore.subscriptions.find((item) => item.id === 'n1');
    expect(updatedNode?.name).toBe('香港 01 - 新名');
    expect(updatedNode?.tags).toEqual(['KeepTag']);

    const toast = toastStore.toasts.at(-1);
    expect(toast?.type).toBe('success');
    expect(toast?.message).toContain('1');
  });

  it('persists atomic batch renames via POST /api/nodes/batch-rename while preserving runtime fields', async () => {
    const db = createMemoryD1({
      subscriptions: [
        {
          id: 'node-1',
          name: 'Old Name',
          url: 'vless://11111111-1111-1111-1111-111111111111@hk.example.com:443#Old%20Name',
          enabled: true,
          tags: ['HK'],
          latency: 48,
          status: 'ok',
          latencyMode: 'tcping',
          lastTestedAt: '2026-11-28T10:00:00Z',
          configVersion: 2,
          sortIndex: 0,
        },
      ],
    });
    const { env, cookie } = await createAuthedEnv(db);

    const res = await handleApiRequest(
      makeAuthedRequest('/api/nodes/batch-rename', cookie, {
        body: {
          updates: [
            {
              id: 'node-1',
              name: 'Renamed HK Node',
              url: 'vless://11111111-1111-1111-1111-111111111111@hk.example.com:443#Renamed%20HK%20Node',
            },
          ],
        },
      }),
      env,
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.data).toHaveLength(1);
    expect(json.data[0].name).toBe('Renamed HK Node');
    expect(json.data[0].configVersion).toBe(3);
    expect(json.data[0].latency).toBe(48);
    expect(json.data[0].status).toBe('ok');
    expect(json.data[0].tags).toEqual(['HK']);

    const badRes = await handleApiRequest(
      makeAuthedRequest('/api/nodes/batch-rename', cookie, {
        body: {
          updates: [
            {
              id: 'node-1',
              name: 'Bad',
              url: 'not-a-valid-protocol://bad',
            },
          ],
        },
      }),
      env,
    );
    expect(badRes.status).toBe(400);
  });
});
