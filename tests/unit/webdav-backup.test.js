import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryD1 } from '../helpers/memory-d1.js';

const sampleSubscriptions = [
  {
    id: 'airport-1',
    name: '机场订阅',
    url: 'https://airport.example/sub',
    includeRules: ['HK'],
    excludeRules: ['倍率'],
  },
  { id: 'manual-1', name: '手动节点', url: 'vmess://sanitized', groups: ['manual'] },
];
const sampleProfiles = [
  {
    id: 'profile-1',
    name: '订阅组',
    subscriptions: ['airport-1'],
    manualNodes: ['manual-1'],
    transformMode: 'smart',
    smartPreset: 'balanced',
  },
];
const sampleTemplates = [
  {
    id: 'tpl-1',
    name: '自定义规则',
    description: '',
    type: 'ini',
    content: '[custom]\nruleset=🎯 全球直连,[]MATCH',
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

function createEnv(settings = {}) {
  return {
    MISUB_DB: createMemoryD1({
      main: {
        storageType: 'd1',
        myToken: 'backup-token',
        webdavBackup: {
          enabled: true,
          endpoint: 'https://dav.example/remote.php/dav/files/user',
          username: 'user',
          password: 'secret',
          remotePath: '/MiSub',
          backupScope: 'dataOnly',
        },
        adminPassword: 'should-not-export',
        cookieSecret: 'should-not-export',
        ...settings,
      },
      subscriptions: sampleSubscriptions,
      profiles: sampleProfiles,
      rule_templates: sampleTemplates,
      unrelated_key: { keep: true },
    }),
  };
}

describe('WebDAV backup payload and restore', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it('builds data-only payload with complete business collections but without settings', async () => {
    const { buildBackupPayload } = await import('../../functions/modules/handlers/webdav-backup-handler.js');
    const payload = await buildBackupPayload(createEnv(), {
      scope: 'dataOnly',
      trigger: 'manual',
    });

    expect(payload.app).toBe('MiSub');
    expect(payload.type).toBe('misub-backup');
    expect(payload.scope).toBe('dataOnly');
    expect(payload.data.subscriptions).toEqual(sampleSubscriptions);
    expect(payload.data.profiles).toEqual(sampleProfiles);
    expect(payload.data.ruleTemplates).toHaveLength(1);
    expect(payload.data.ruleTemplates[0]).toMatchObject({
      id: 'tpl-1',
      name: '自定义规则',
      type: 'ini',
      content: '[custom]\nruleset=🎯 全球直连,[]MATCH',
      enabled: true,
    });
    expect(payload.data.settings).toBeNull();
  });

  it('builds data-and-settings payload while excluding WebDAV config and runtime secrets', async () => {
    const { buildBackupPayload } = await import('../../functions/modules/handlers/webdav-backup-handler.js');
    const payload = await buildBackupPayload(
      createEnv({ cronSecret: 'keep-cron-for-restore', fileName: 'MiSubTest' }),
      { scope: 'dataAndSettings' },
    );

    expect(payload.scope).toBe('dataAndSettings');
    expect(payload.data.settings.fileName).toBe('MiSubTest');
    expect(payload.data.settings.cronSecret).toBe('keep-cron-for-restore');
    expect(payload.data.settings.webdavBackup).toBeUndefined();
    expect(payload.data.settings.adminPassword).toBeUndefined();
    expect(payload.data.settings.cookieSecret).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain('secret');
    expect(JSON.stringify(payload)).not.toContain('https://dav.example');
  });

  it('restores data-only backups by replacing MiSub collections without touching settings or unknown keys', async () => {
    const { restoreBackupPayload } = await import('../../functions/modules/handlers/webdav-backup-handler.js');
    const env = createEnv({ fileName: 'Before' });
    const restorePayload = {
      version: 1,
      app: 'MiSub',
      type: 'misub-backup',
      scope: 'dataOnly',
      data: {
        subscriptions: [{ id: 'new-sub', name: 'New', url: 'https://new.example/sub' }],
        profiles: [
          {
            id: 'new-profile',
            name: 'New Profile',
            subscriptions: ['new-sub'],
            manualNodes: [],
          },
        ],
        ruleTemplates: [{ id: 'new-tpl', name: 'New Template', content: 'rules: []' }],
        settings: null,
      },
    };

    const result = await restoreBackupPayload(env, restorePayload, { createSnapshot: false });
    const kv = env.MISUB_DB.dump();

    expect(result.success).toBe(true);
    expect(JSON.parse(kv.subscriptions)).toEqual(restorePayload.data.subscriptions);
    expect(JSON.parse(kv.profiles)).toEqual(restorePayload.data.profiles);
    expect(JSON.parse(kv.rule_templates)).toEqual(restorePayload.data.ruleTemplates);
    expect(JSON.parse(kv.main).fileName).toBe('Before');
    expect(JSON.parse(kv.unrelated_key)).toEqual({ keep: true });
  });

  it('restores data-and-settings backups but preserves current WebDAV config', async () => {
    const { restoreBackupPayload } = await import('../../functions/modules/handlers/webdav-backup-handler.js');
    const env = createEnv({ fileName: 'Before' });
    const currentWebdav = JSON.parse(env.MISUB_DB.dump().main).webdavBackup;

    await restoreBackupPayload(
      env,
      {
        version: 1,
        app: 'MiSub',
        type: 'misub-backup',
        scope: 'dataAndSettings',
        data: {
          subscriptions: [],
          profiles: [],
          ruleTemplates: [],
          settings: {
            fileName: 'Restored',
            webdavBackup: { endpoint: 'https://old.example', password: 'old-secret' },
            adminPassword: 'bad',
            cookieSecret: 'bad',
          },
        },
      },
      { createSnapshot: false },
    );

    const settings = JSON.parse(env.MISUB_DB.dump().main);
    expect(settings.fileName).toBe('Restored');
    expect(settings.webdavBackup).toEqual(currentWebdav);
    expect(settings.adminPassword).toBeUndefined();
    expect(settings.cookieSecret).toBeUndefined();
  });

  it('normalizes PROPFIND hrefs relative to the configured endpoint before fetching a backup', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          `<?xml version="1.0"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/remote.php/dav/files/user/MiSub/</d:href></d:response>
          <d:response><d:href>https://dav.example/remote.php/dav/files/user/MiSub/misub-backup-2026-08-09%2012-00-00.json</d:href></d:response>
        </d:multistatus>`,
          { status: 207 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: 'misub-backup',
            version: 1,
            scope: 'dataOnly',
            data: {
              subscriptions: [],
              profiles: [],
              ruleTemplates: [],
              settings: null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const { listWebdavBackupFiles, fetchWebdavBackupFile } =
      await import('../../functions/modules/handlers/webdav-backup-handler.js');
    const env = createEnv();
    const files = await listWebdavBackupFiles(env);

    expect(files).toEqual([
      {
        path: '/MiSub/misub-backup-2026-08-09 12-00-00.json',
        name: 'misub-backup-2026-08-09 12-00-00.json',
      },
    ]);

    await fetchWebdavBackupFile(env, files[0].path);

    expect(fetchMock.mock.calls[0][0]).toBe('https://dav.example/remote.php/dav/files/user/MiSub');
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://dav.example/remote.php/dav/files/user/MiSub/misub-backup-2026-08-09%2012-00-00.json',
    );
  });

  it('formats backup filenames in UTC+8', async () => {
    const { formatBackupFilename } = await import('../../functions/modules/handlers/webdav-backup-handler.js');
    const now = new Date('2026-08-10T16:30:45.000Z');

    expect(formatBackupFilename('backup-{datetime}-{date}.json', now)).toBe(
      'backup-2026-08-11-00-30-45-2026-08-11.json',
    );
  });

  it('includes Master Agent state snapshot when includeAgentState=true and strips 2FA/agent token from settings', async () => {
    const masterSnapshot = {
      version: 1,
      hosts: [{ id: 'h-1', remark: 'CF', addresses: ['104.16.0.1'] }],
      balancers: [{ id: 'b-1', tag: 'pool', selector: ['hk-'], strategy: 'leastPing' }],
      observatory: { enabled: true, mode: 'observatory' },
    };
    const fetchMock = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url === 'http://master.internal:9090/api/v1/state/export') {
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer agent-token-xyz');
        return new Response(JSON.stringify(masterSnapshot), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'http://master.internal:9090/api/v1/state/import' && init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { buildBackupPayload, restoreBackupPayload } = await import(
      '../../functions/modules/handlers/webdav-backup-handler.js'
    );
    const env = createEnv({
      fileName: 'WithAgent',
      twoFactor: {
        enabled: true,
        secret: 'JBSWY3DPEHPK3PXP',
        recoveryCodeHashes: ['hash-1'],
      },
      agentHub: {
        enabled: true,
        endpoint: 'http://master.internal:9090',
        token: 'agent-token-xyz',
      },
    });

    const payload = await buildBackupPayload(env, {
      scope: 'dataAndSettings',
      includeAgentState: true,
    });

    expect(payload.data.settings.twoFactor).toBeUndefined();
    expect(payload.data.settings.agentHub?.token).toBe('');
    expect(payload.data.agentMasterState).toEqual(masterSnapshot);

    const restoreResult = await restoreBackupPayload(env, payload, {
      createSnapshot: false,
      restoreAgentState: true,
    });
    expect(restoreResult.success).toBe(true);
    expect(restoreResult.restored.agentMasterState).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://master.internal:9090/api/v1/state/import',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('keeps D1 backup succeeding with agentStateWarning when Master Agent export fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('bad gateway', { status: 502 })),
    );
    const { buildBackupPayload } = await import('../../functions/modules/handlers/webdav-backup-handler.js');
    const env = createEnv({
      agentHub: {
        enabled: true,
        endpoint: 'http://master.internal:9090',
        token: 'agent-token-xyz',
      },
    });

    const payload = await buildBackupPayload(env, {
      scope: 'dataOnly',
      includeAgentState: true,
    });
    expect(payload.data.agentMasterState).toBeUndefined();
    expect(payload.agentBackupStatus).toMatch(/failed|502/i);
  });
});
