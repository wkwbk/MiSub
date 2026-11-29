<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ChevronDown, ChevronRight } from '@lucide/vue';
import { request } from '@/lib/http.js';
import { useScrollLock } from '@/composables/useScrollLock.js';
import { useBackdropDismiss } from '@/composables/useBackdropDismiss.js';
import Select from '@/components/ui/Select.vue';
import Switch from '@/components/ui/Switch.vue';

interface AgentConfig {
  enabled: boolean;
  endpoint: string;
  hasToken: boolean;
}

interface HealthInfo {
  success: boolean;
  version?: string;
  uptimeSeconds?: number;
  workersTotal?: number;
  workersOnline?: number;
  inboundsTotal?: number;
  probeCore?: string;
  probeCorePath?: string;
  error?: string;
}

interface WorkerInfo {
  id: string;
  name: string;
  region?: string;
  publicHost: string;
  os: string;
  arch: string;
  version: string;
  xrayInstalled: boolean;
  xrayRunning: boolean;
  xrayVersion?: string;
  dryRun: boolean;
  configVersion: number;
  appliedVersion: number;
  inboundsCount: number;
  online: boolean;
  lastSeen: string;
  lastError?: string;
}

interface ClientSpec {
  id?: string;
  email: string;
  uuid?: string;
  password?: string;
  flow?: string;
  enable: boolean;
  expiryTime: number;
  totalGB: number;
  up?: number;
  down?: number;
  subSync: boolean;
  shareLink?: string;
}

interface StreamSettings {
  network: 'tcp' | 'ws' | 'grpc' | 'xhttp';
  security: 'none' | 'tls' | 'reality';
  wsSettings?: { path: string; host: string };
  grpcSettings?: { serviceName: string; multiMode: boolean };
  xhttpSettings?: { path: string; host: string; mode: 'auto' | 'packet-up' | 'stream-up' | 'stream-one' };
  tlsSettings?: { serverName: string; alpn: string[]; certFile: string; keyFile: string };
  realitySettings?: {
    dest: string;
    serverNames: string[];
    privateKey: string;
    publicKey: string;
    shortIds: string[];
    fingerprint: string;
    spiderX: string;
  };
}

interface InboundSpec {
  id: string;
  workerId: string;
  tag: string;
  remark: string;
  protocol: 'vless' | 'vmess' | 'trojan' | 'shadowsocks';
  listen: string;
  port: number;
  enabled: boolean;
  method?: string;
  password?: string;
  streamSettings: StreamSettings;
  sniffing: { enabled: boolean; destOverride: string[] };
  clients: ClientSpec[];
  up?: number;
  down?: number;
  shareLink?: string;
  createdAt: string;
}

interface OutboundSpec {
  id: string;
  tag: string;
  remark?: string;
  protocol: string;
  isDefault?: boolean;
  sourceUri?: string;
  settings?: Record<string, unknown>;
  createdAt?: string;
}

interface RoutingRuleSpec {
  id: string;
  remark?: string;
  enabled: boolean;
  type: string;
  inboundTag?: string[];
  domain?: string[];
  ip?: string[];
  protocol?: string[];
  outboundTag: string;
}

interface ProbeResult {
  id?: string;
  name?: string;
  url: string;
  host?: string;
  port?: number;
  ok: boolean;
  latencyMs: number;
  mode: string;
  probeMode?: 'core' | 'tcp-fallback';
  coreEngine?: string;
  exitIp?: string;
  country?: string;
  asn?: string;
  org?: string;
  speedMbps?: number;
  error?: string;
}

interface EditableClient {
  id?: string;
  email: string;
  uuid: string;
  password: string;
  flow: string;
  enable: boolean;
  expiryLocal: string;
  totalGBInput: number;
  subSync: boolean;
  shareLink?: string;
}

const BYTES_PER_GB = 1024 * 1024 * 1024;
const SS_METHODS = [
  '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm',
  'aes-256-gcm',
  'aes-128-gcm',
  'chacha20-ietf-poly1305',
];
const FINGERPRINTS = ['chrome', 'firefox', 'safari', 'ios', 'android', 'edge', 'random'];
const XHTTP_MODES = ['auto', 'packet-up', 'stream-up', 'stream-one'] as const;

const PROBE_MODE_OPTIONS = [
  { value: 'latency', label: '仅真实延迟 (URLTest)' },
  { value: 'geo', label: '延迟 + 落地 IP / 国家' },
  { value: 'speed', label: '延迟 + 落地 + 下载测速' },
];
const OUTBOUND_PROTOCOL_OPTIONS = [
  { value: 'socks', label: 'SOCKS5 代理出站' },
  { value: 'wireguard', label: 'WireGuard / WARP' },
  { value: 'freedom', label: 'Freedom 直连' },
  { value: 'blackhole', label: 'Blackhole 黑洞' },
];
const INBOUND_PROTOCOL_OPTIONS = [
  { value: 'vless', label: 'VLESS' },
  { value: 'vmess', label: 'VMess' },
  { value: 'trojan', label: 'Trojan' },
  { value: 'shadowsocks', label: 'Shadowsocks (含 SS2022)' },
];
const SS_METHOD_OPTIONS = SS_METHODS.map((m) => ({ value: m, label: m }));
const NETWORK_OPTIONS = [
  { value: 'tcp', label: 'TCP (Raw)' },
  { value: 'ws', label: 'WebSocket (WS)' },
  { value: 'grpc', label: 'gRPC' },
  { value: 'xhttp', label: 'XHTTP' },
];
const SECURITY_OPTIONS = [
  { value: 'none', label: 'None' },
  { value: 'tls', label: 'TLS' },
  { value: 'reality', label: 'REALITY' },
];
const XHTTP_MODE_OPTIONS = XHTTP_MODES.map((m) => ({ value: m, label: m }));
const FINGERPRINT_OPTIONS = FINGERPRINTS.map((fp) => ({ value: fp, label: fp }));
const FLOW_OPTIONS = [
  { value: '', label: '无' },
  { value: 'xtls-rprx-vision', label: 'xtls-rprx-vision' },
];

const endpoint = ref('http://127.0.0.1:18080');
const token = ref('');
const hasToken = ref(false);
const savingConfig = ref(false);
const testingHealth = ref(false);
const loadingData = ref(false);
const statusMessage = ref('');
const errorMessage = ref('');

const health = ref<HealthInfo | null>(null);
const workers = ref<WorkerInfo[]>([]);
const selectedWorkerId = ref('');
const activeWorkerTab = ref<'inbounds' | 'outbounds' | 'routing'>('inbounds');
const inbounds = ref<InboundSpec[]>([]);
const outbounds = ref<OutboundSpec[]>([]);
const routingRules = ref<RoutingRuleSpec[]>([]);
const expandedInboundIds = ref<Record<string, boolean>>({});

// Outbound creation state
const importOutboundUri = ref('');
const importOutboundTag = ref('');
const importOutboundRemark = ref('');
const importOutboundDefault = ref(false);
const savingOutbound = ref(false);
const showManualOutboundForm = ref(false);
const manualOutbound = reactive({
  protocol: 'socks' as 'socks' | 'wireguard' | 'freedom' | 'blackhole',
  tag: '',
  remark: '',
  isDefault: false,
  socksHost: '',
  socksPort: 1080,
  socksUser: '',
  socksPass: '',
  wgSecretKey: '',
  wgLocalAddress: '172.16.0.2/32',
  wgPeerPublicKey: 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=',
  wgEndpoint: 'engage.cloudflareclient.com:2408',
  wgReserved: '',
});

// Routing creation state
const presetInboundTag = ref('');
const presetOutboundTag = ref('direct');
const savingRouting = ref(false);
const customRule = reactive({
  remark: '',
  inboundTag: '',
  domain: '',
  ip: '',
  protocol: '',
  outboundTag: 'blocked',
});

// Drawer state
const drawerOpen = ref(false);
const editingInboundId = ref<string | null>(null);
const savingInbound = ref(false);
const generatingKeys = ref(false);

const { handleBackdropPointerDown, handleBackdropClick } = useBackdropDismiss(() => {
  drawerOpen.value = false;
});
useScrollLock(() => drawerOpen.value);

const form = reactive({
  workerId: '',
  remark: '',
  protocol: 'vless' as 'vless' | 'vmess' | 'trojan' | 'shadowsocks',
  port: 24443,
  listen: '0.0.0.0',
  enabled: true,
  method: '2022-blake3-aes-128-gcm',
  password: '',
  sniffingEnabled: true,
  network: 'tcp' as 'tcp' | 'ws' | 'grpc' | 'xhttp',
  security: 'reality' as 'none' | 'tls' | 'reality',
  // Transport
  wsPath: '/',
  wsHost: '',
  grpcServiceName: 'grpc',
  grpcMultiMode: false,
  xhttpPath: '/',
  xhttpHost: '',
  xhttpMode: 'auto' as 'auto' | 'packet-up' | 'stream-up' | 'stream-one',
  // TLS
  tlsServerName: '',
  tlsAlpn: 'h2,http/1.1',
  tlsCertFile: '',
  tlsKeyFile: '',
  // REALITY
  realityDest: 'www.microsoft.com:443',
  realityServerNames: 'www.microsoft.com',
  realityPrivateKey: '',
  realityPublicKey: '',
  realityShortIds: '',
  realityFingerprint: 'chrome',
  realitySpiderX: '/',
  // Clients
  clients: [] as EditableClient[],
});

// Probe state
const probeInput = ref('https://www.gstatic.com/generate_204\n1.1.1.1:443');
const probeMode = ref<'latency' | 'geo' | 'speed'>('latency');
const probeCoreEngine = ref('');
const probing = ref(false);
const probeResults = ref<ProbeResult[]>([]);

const onlineWorkers = computed(() => workers.value.filter((w) => w.online));
const selectedWorker = computed(() => workers.value.find((w) => w.id === selectedWorkerId.value) || workers.value[0] || null);
const workerInbounds = computed(() => {
  const wk = selectedWorker.value;
  if (!wk) return inbounds.value;
  return inbounds.value.filter((ib) => ib.workerId === wk.id);
});
const usesUUID = computed(() => form.protocol === 'vless' || form.protocol === 'vmess');
const supportsStream = computed(() => form.protocol !== 'shadowsocks');
const workerOptions = computed(() =>
  workers.value.map((wk) => ({ value: wk.id, label: `${wk.name} (${wk.publicHost})` })),
);
const inboundTagOptions = computed(() => [
  { value: '', label: '选择入站（默认首个）' },
  ...workerInbounds.value.map((ib) => ({ value: ib.tag, label: `${ib.remark} (${ib.tag})` })),
]);
const outboundTagOptions = computed(() =>
  outbounds.value.map((ob) => ({ value: ob.tag, label: `${ob.tag} (${ob.protocol})` })),
);
const customOutboundTagOptions = computed(() =>
  outbounds.value.map((ob) => ({ value: ob.tag, label: `→ ${ob.tag}` })),
);

function setFlash(msg: string, isError = false) {
  if (isError) {
    errorMessage.value = msg;
    statusMessage.value = '';
  } else {
    statusMessage.value = msg;
    errorMessage.value = '';
  }
}

function toDatetimeLocal(ms: number): string {
  if (!ms || ms <= 0) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromDatetimeLocal(val: string): number {
  if (!val || !val.trim()) return 0;
  const t = new Date(val).getTime();
  return Number.isFinite(t) && t > 0 ? t : 0;
}

function formatBytes(bytes?: number): string {
  const val = Math.max(0, Number(bytes) || 0);
  if (val < 1024) return `${val} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = val / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[u]}`;
}

function getUsagePercent(c: ClientSpec): number {
  if (!c.totalGB || c.totalGB <= 0) return 0;
  const used = (c.up || 0) + (c.down || 0);
  return Math.min(100, Math.round((used / c.totalGB) * 100));
}

function isQuotaExceeded(c: ClientSpec): boolean {
  return Boolean(c.totalGB && c.totalGB > 0 && (c.up || 0) + (c.down || 0) >= c.totalGB);
}

function getExpiryBadge(ms: number): { label: string; cls: string } {
  if (!ms || ms <= 0) {
    return { label: '永不过期', cls: 'bg-zinc-500/15 text-fg-muted' };
  }
  const diffMs = ms - Date.now();
  if (diffMs <= 0) {
    return { label: '已过期', cls: 'bg-rose-500/15 text-rose-600 dark:text-rose-400' };
  }
  const days = Math.ceil(diffMs / (24 * 60 * 60 * 1000));
  if (days <= 3) {
    return { label: `剩 ${days} 天`, cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400' };
  }
  return { label: `剩 ${days} 天`, cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' };
}

function isClientExpired(c: ClientSpec): boolean {
  return Boolean(c.expiryTime && c.expiryTime > 0 && c.expiryTime <= Date.now());
}

function toggleExpand(id: string) {
  expandedInboundIds.value[id] = !expandedInboundIds.value[id];
}

function createEmptyClient(index = 1): EditableClient {
  return {
    email: `user-${index}`,
    uuid: '',
    password: '',
    flow: form.protocol === 'vless' && form.network === 'tcp' && form.security === 'reality' ? 'xtls-rprx-vision' : '',
    enable: true,
    expiryLocal: '',
    totalGBInput: 0,
    subSync: true,
  };
}

function openCreateDrawer() {
  editingInboundId.value = null;
  form.workerId = workers.value[0]?.id || '';
  form.remark = '';
  form.protocol = 'vless';
  form.port = 24443 + inbounds.value.length;
  form.listen = '0.0.0.0';
  form.enabled = true;
  form.method = '2022-blake3-aes-128-gcm';
  form.password = '';
  form.sniffingEnabled = true;
  form.network = 'tcp';
  form.security = 'reality';
  form.wsPath = '/';
  form.wsHost = '';
  form.grpcServiceName = 'grpc';
  form.grpcMultiMode = false;
  form.xhttpPath = '/';
  form.xhttpHost = '';
  form.xhttpMode = 'auto';
  form.tlsServerName = '';
  form.tlsAlpn = 'h2,http/1.1';
  form.tlsCertFile = '';
  form.tlsKeyFile = '';
  form.realityDest = 'www.microsoft.com:443';
  form.realityServerNames = 'www.microsoft.com';
  form.realityPrivateKey = '';
  form.realityPublicKey = '';
  form.realityShortIds = '';
  form.realityFingerprint = 'chrome';
  form.realitySpiderX = '/';
  form.clients = [createEmptyClient(1)];
  drawerOpen.value = true;
}

function openEditDrawer(ib: InboundSpec) {
  editingInboundId.value = ib.id;
  form.workerId = ib.workerId;
  form.remark = ib.remark;
  form.protocol = ib.protocol;
  form.port = ib.port;
  form.listen = ib.listen || '0.0.0.0';
  form.enabled = ib.enabled !== false;
  form.method = ib.method || '2022-blake3-aes-128-gcm';
  form.password = ib.password || '';
  form.sniffingEnabled = ib.sniffing?.enabled !== false;

  const ss = ib.streamSettings || { network: 'tcp', security: 'none' };
  form.network = ss.network || 'tcp';
  form.security = ss.security || 'none';

  form.wsPath = ss.wsSettings?.path || '/';
  form.wsHost = ss.wsSettings?.host || '';
  form.grpcServiceName = ss.grpcSettings?.serviceName || 'grpc';
  form.grpcMultiMode = Boolean(ss.grpcSettings?.multiMode);
  form.xhttpPath = ss.xhttpSettings?.path || '/';
  form.xhttpHost = ss.xhttpSettings?.host || '';
  form.xhttpMode = ss.xhttpSettings?.mode || 'auto';

  form.tlsServerName = ss.tlsSettings?.serverName || '';
  form.tlsAlpn = (ss.tlsSettings?.alpn || ['h2', 'http/1.1']).join(',');
  form.tlsCertFile = ss.tlsSettings?.certFile || '';
  form.tlsKeyFile = ss.tlsSettings?.keyFile || '';

  form.realityDest = ss.realitySettings?.dest || 'www.microsoft.com:443';
  form.realityServerNames = (ss.realitySettings?.serverNames || ['www.microsoft.com']).join(',');
  form.realityPrivateKey = ss.realitySettings?.privateKey || '';
  form.realityPublicKey = ss.realitySettings?.publicKey || '';
  form.realityShortIds = (ss.realitySettings?.shortIds || []).join(',');
  form.realityFingerprint = ss.realitySettings?.fingerprint || 'chrome';
  form.realitySpiderX = ss.realitySettings?.spiderX || '/';

  form.clients = (ib.clients || []).map((c) => ({
    id: c.id,
    email: c.email || '',
    uuid: c.uuid || '',
    password: c.password || '',
    flow: c.flow || '',
    enable: c.enable !== false,
    expiryLocal: toDatetimeLocal(c.expiryTime),
    totalGBInput: c.totalGB ? Number((c.totalGB / BYTES_PER_GB).toFixed(2)) : 0,
    subSync: c.subSync !== false,
    shareLink: c.shareLink,
  }));
  if (form.clients.length === 0) {
    form.clients = [createEmptyClient(1)];
  }
  drawerOpen.value = true;
}

function addClientRow() {
  form.clients.push(createEmptyClient(form.clients.length + 1));
}

function removeClientRow(index: number) {
  if (form.clients.length <= 1) return;
  form.clients.splice(index, 1);
}

async function generateRealityKeys() {
  generatingKeys.value = true;
  try {
    const res = await request<{ success: boolean; privateKey: string; publicKey: string; shortId: string }>(
      '/api/agent/xray/reality-keypair',
      { method: 'POST' },
    );
    if (res.success) {
      form.realityPrivateKey = res.privateKey;
      form.realityPublicKey = res.publicKey;
      if (!form.realityShortIds.trim() && res.shortId) {
        form.realityShortIds = res.shortId;
      }
      setFlash('已生成 X25519 REALITY 密钥对');
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  } finally {
    generatingKeys.value = false;
  }
}

async function generateRandomShortId() {
  try {
    const res = await request<{ success: boolean; shortId: string }>('/api/agent/xray/uuid');
    if (res.success && res.shortId) {
      form.realityShortIds = res.shortId;
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

async function generateClientCredential(idx: number) {
  try {
    const res = await request<{ success: boolean; uuid: string }>('/api/agent/xray/uuid');
    if (res.success && res.uuid && form.clients[idx]) {
      if (usesUUID.value) {
        form.clients[idx].uuid = res.uuid;
      } else {
        form.clients[idx].password = res.uuid;
      }
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

function splitCommaList(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function submitInbound() {
  if (!form.workerId) {
    setFlash('请先选择一个子节点（Worker Agent）', true);
    return;
  }
  savingInbound.value = true;
  try {
    const streamSettings: StreamSettings = {
      network: supportsStream.value ? form.network : 'tcp',
      security: supportsStream.value ? form.security : 'none',
    };
    if (supportsStream.value) {
      if (form.network === 'ws') {
        streamSettings.wsSettings = { path: form.wsPath.trim() || '/', host: form.wsHost.trim() };
      } else if (form.network === 'grpc') {
        streamSettings.grpcSettings = {
          serviceName: form.grpcServiceName.trim() || 'grpc',
          multiMode: form.grpcMultiMode,
        };
      } else if (form.network === 'xhttp') {
        streamSettings.xhttpSettings = {
          path: form.xhttpPath.trim() || '/',
          host: form.xhttpHost.trim(),
          mode: form.xhttpMode,
        };
      }

      if (form.security === 'tls') {
        streamSettings.tlsSettings = {
          serverName: form.tlsServerName.trim(),
          alpn: splitCommaList(form.tlsAlpn),
          certFile: form.tlsCertFile.trim(),
          keyFile: form.tlsKeyFile.trim(),
        };
      } else if (form.security === 'reality') {
        streamSettings.realitySettings = {
          dest: form.realityDest.trim(),
          serverNames: splitCommaList(form.realityServerNames),
          privateKey: form.realityPrivateKey.trim(),
          publicKey: form.realityPublicKey.trim(),
          shortIds: splitCommaList(form.realityShortIds),
          fingerprint: form.realityFingerprint || 'chrome',
          spiderX: form.realitySpiderX.trim(),
        };
      }
    }

    const clientsPayload: ClientSpec[] = form.clients.map((c) => ({
      id: c.id,
      email: c.email.trim(),
      uuid: usesUUID.value ? c.uuid.trim() : undefined,
      password: usesUUID.value ? undefined : c.password.trim(),
      flow: form.protocol === 'vless' && form.network === 'tcp' ? c.flow.trim() : '',
      enable: c.enable,
      expiryTime: fromDatetimeLocal(c.expiryLocal),
      totalGB: c.totalGBInput > 0 ? Math.round(c.totalGBInput * BYTES_PER_GB) : 0,
      subSync: c.subSync,
    }));

    const payload = {
      workerId: form.workerId,
      remark: form.remark.trim(),
      protocol: form.protocol,
      port: Number(form.port),
      listen: form.listen.trim() || '0.0.0.0',
      enabled: form.enabled,
      method: form.protocol === 'shadowsocks' ? form.method : undefined,
      password: form.protocol === 'shadowsocks' ? form.password.trim() : undefined,
      streamSettings,
      sniffing: {
        enabled: form.sniffingEnabled,
        destOverride: ['http', 'tls', 'quic', 'fakedns'],
      },
      clients: clientsPayload,
    };

    const url = editingInboundId.value
      ? `/api/agent/inbounds/${encodeURIComponent(editingInboundId.value)}`
      : '/api/agent/inbounds';
    const method = editingInboundId.value ? 'PUT' : 'POST';

    const res = await request<{
      success: boolean;
      inbound?: InboundSpec;
      syncedCount?: number;
      removedCount?: number;
      error?: string;
    }>(url, { method, body: JSON.stringify(payload) });

    if (res.success) {
      drawerOpen.value = false;
      if (res.inbound?.id) {
        expandedInboundIds.value[res.inbound.id] = true;
      }
      setFlash(
        `${editingInboundId.value ? '入站已更新' : '入站已创建'}并推送给子节点（同步 MiSub 节点 ${res.syncedCount ?? 0} 条）`,
      );
      await refreshAll();
    } else {
      setFlash(res.error || '保存入站失败', true);
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  } finally {
    savingInbound.value = false;
  }
}

async function toggleClientEnable(ib: InboundSpec, client: ClientSpec) {
  if (!client.id) return;
  try {
    const res = await request<{ success: boolean; syncedCount?: number; removedCount?: number }>(
      `/api/agent/inbounds/${encodeURIComponent(ib.id)}/clients/${encodeURIComponent(client.id)}`,
      {
        method: 'PUT',
        body: JSON.stringify({ ...client, enable: !client.enable }),
      },
    );
    if (res.success) {
      setFlash(`用户 ${client.email} 已${!client.enable ? '启用' : '停用'}，并同步更新 MiSub 节点`);
      await refreshAll();
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

async function deleteSingleClient(ib: InboundSpec, client: ClientSpec) {
  if (!client.id) return;
  try {
    await request(`/api/agent/inbounds/${encodeURIComponent(ib.id)}/clients/${encodeURIComponent(client.id)}`, {
      method: 'DELETE',
    });
    setFlash(`已删除用户 ${client.email}`);
    await refreshAll();
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

async function resetInboundTraffic(ib: InboundSpec) {
  try {
    await request(`/api/agent/inbounds/${encodeURIComponent(ib.id)}/reset-traffic`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    setFlash(`已重置入站「${ib.remark}」及旗下所有用户的流量计数`);
    await refreshAll();
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

async function resetClientTraffic(ib: InboundSpec, client: ClientSpec) {
  if (!client.id) return;
  try {
    const reEnable = isQuotaExceeded(client) && !isClientExpired(client);
    await request(
      `/api/agent/inbounds/${encodeURIComponent(ib.id)}/clients/${encodeURIComponent(client.id)}/reset-traffic`,
      {
        method: 'POST',
        body: JSON.stringify({ reEnable }),
      },
    );
    setFlash(
      reEnable
        ? `已重置用户 ${client.email} 的流量并自动重新启用`
        : `已重置用户 ${client.email} 的流量计数`,
    );
    await refreshAll();
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

async function deleteInbound(id: string) {
  try {
    await request(`/api/agent/inbounds/${encodeURIComponent(id)}`, { method: 'DELETE' });
    setFlash(`已删除入站 ${id}，子节点配置与 MiSub 节点已同步清理`);
    await refreshAll();
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

async function copyShareLink(link?: string) {
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    setFlash('节点分享链接已复制到剪贴板');
  } catch {
    setFlash('复制失败，请手动选中复制', true);
  }
}

async function loadConfig() {
  try {
    const res = await request<{ success: boolean; config: AgentConfig }>('/api/agent/config');
    if (res.config) {
      if (res.config.endpoint) endpoint.value = res.config.endpoint;
      hasToken.value = res.config.hasToken;
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

async function saveConfig() {
  savingConfig.value = true;
  try {
    const res = await request<{ success: boolean; config: AgentConfig }>('/api/agent/config', {
      method: 'POST',
      body: JSON.stringify({
        enabled: true,
        endpoint: endpoint.value.trim(),
        token: token.value.trim(),
      }),
    });
    hasToken.value = res.config.hasToken;
    token.value = '';
    setFlash('Master Agent 配置已保存');
    await refreshAll();
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  } finally {
    savingConfig.value = false;
  }
}

async function testHealth() {
  testingHealth.value = true;
  try {
    const res = await request<HealthInfo>('/api/agent/health', {
      method: 'POST',
      body: JSON.stringify({
        endpoint: endpoint.value.trim(),
        token: token.value.trim(),
      }),
    });
    health.value = res;
    if (res.success) {
      setFlash(`连接成功：Master Agent v${res.version || ''}（在线子节点 ${res.workersOnline ?? 0}/${res.workersTotal ?? 0}）`);
    } else {
      setFlash(res.error || '健康检查失败', true);
    }
  } catch (err) {
    health.value = null;
    setFlash(err instanceof Error ? err.message : String(err), true);
  } finally {
    testingHealth.value = false;
  }
}

async function loadWorkerNetworkConfig(workerId: string) {
  if (!workerId) {
    outbounds.value = [];
    routingRules.value = [];
    return;
  }
  try {
    const [oRes, rRes] = await Promise.all([
      request<{ success: boolean; outbounds?: OutboundSpec[] }>(
        `/api/agent/workers/${encodeURIComponent(workerId)}/outbounds`,
      ),
      request<{ success: boolean; rules?: RoutingRuleSpec[] }>(
        `/api/agent/workers/${encodeURIComponent(workerId)}/routing`,
      ),
    ]);
    outbounds.value = Array.isArray(oRes.outbounds) ? oRes.outbounds : [];
    routingRules.value = Array.isArray(rRes.rules) ? rRes.rules : [];
    if (outbounds.value.length > 0 && !outbounds.value.some((o) => o.tag === presetOutboundTag.value)) {
      presetOutboundTag.value = outbounds.value[0].tag;
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

async function selectWorker(workerId: string) {
  selectedWorkerId.value = workerId;
  await loadWorkerNetworkConfig(workerId);
}

async function importChainOutbound() {
  const wk = selectedWorker.value;
  if (!wk) return;
  if (!importOutboundUri.value.trim()) {
    setFlash('请粘贴节点分享链接（vless:// / vmess:// / trojan:// / socks5://）', true);
    return;
  }
  savingOutbound.value = true;
  try {
    const res = await request<{ success: boolean; outbounds?: OutboundSpec[]; error?: string }>(
      `/api/agent/workers/${encodeURIComponent(wk.id)}/outbounds`,
      {
        method: 'POST',
        body: JSON.stringify({
          sourceUri: importOutboundUri.value.trim(),
          tag: importOutboundTag.value.trim(),
          remark: importOutboundRemark.value.trim(),
          isDefault: importOutboundDefault.value,
        }),
      },
    );
    if (res.success) {
      outbounds.value = Array.isArray(res.outbounds) ? res.outbounds : outbounds.value;
      importOutboundUri.value = '';
      importOutboundTag.value = '';
      importOutboundRemark.value = '';
      importOutboundDefault.value = false;
      setFlash('已导入链式落地出站并推送新配置版本');
    } else {
      setFlash(res.error || '导入出站失败', true);
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  } finally {
    savingOutbound.value = false;
  }
}

async function addManualOutbound() {
  const wk = selectedWorker.value;
  if (!wk) return;
  savingOutbound.value = true;
  try {
    const body: Record<string, unknown> = {
      protocol: manualOutbound.protocol,
      tag: manualOutbound.tag.trim(),
      remark: manualOutbound.remark.trim(),
      isDefault: manualOutbound.isDefault,
    };
    if (manualOutbound.protocol === 'socks') {
      body.settings = {
        servers: [
          {
            address: manualOutbound.socksHost.trim(),
            port: Number(manualOutbound.socksPort) || 1080,
            ...(manualOutbound.socksUser.trim()
              ? { users: [{ user: manualOutbound.socksUser.trim(), pass: manualOutbound.socksPass }] }
              : {}),
          },
        ],
      };
    } else if (manualOutbound.protocol === 'wireguard') {
      body.secretKey = manualOutbound.wgSecretKey.trim();
      body.localAddress = manualOutbound.wgLocalAddress.trim();
      body.peerPublicKey = manualOutbound.wgPeerPublicKey.trim();
      body.endpoint = manualOutbound.wgEndpoint.trim();
      const resNums = splitCommaList(manualOutbound.wgReserved)
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n));
      if (resNums.length === 3) {
        body.reserved = resNums;
      }
    }
    const res = await request<{ success: boolean; outbounds?: OutboundSpec[]; error?: string }>(
      `/api/agent/workers/${encodeURIComponent(wk.id)}/outbounds`,
      { method: 'POST', body: JSON.stringify(body) },
    );
    if (res.success) {
      outbounds.value = Array.isArray(res.outbounds) ? res.outbounds : outbounds.value;
      showManualOutboundForm.value = false;
      manualOutbound.tag = '';
      manualOutbound.remark = '';
      setFlash('已添加出站并递增节点配置版本');
    } else {
      setFlash(res.error || '添加出站失败', true);
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  } finally {
    savingOutbound.value = false;
  }
}

async function setDefaultOutbound(ob: OutboundSpec) {
  const wk = selectedWorker.value;
  if (!wk) return;
  try {
    const res = await request<{ success: boolean; outbounds?: OutboundSpec[] }>(
      `/api/agent/workers/${encodeURIComponent(wk.id)}/outbounds/${encodeURIComponent(ob.id)}`,
      { method: 'PUT', body: JSON.stringify({ isDefault: true }) },
    );
    if (res.success && Array.isArray(res.outbounds)) {
      outbounds.value = res.outbounds;
      setFlash(`已将出站「${ob.tag}」设为默认出口`);
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

async function deleteOutbound(ob: OutboundSpec) {
  const wk = selectedWorker.value;
  if (!wk) return;
  try {
    const res = await request<{ success: boolean; outbounds?: OutboundSpec[] }>(
      `/api/agent/workers/${encodeURIComponent(wk.id)}/outbounds/${encodeURIComponent(ob.id)}`,
      { method: 'DELETE' },
    );
    if (res.success && Array.isArray(res.outbounds)) {
      outbounds.value = res.outbounds;
      setFlash(`已移除出站「${ob.tag}」`);
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

async function applyRoutingPreset(preset: 'block-bt-ads' | 'inbound-chain' | 'ai-streaming') {
  const wk = selectedWorker.value;
  if (!wk) return;
  savingRouting.value = true;
  try {
    const payload: Record<string, unknown> = { preset };
    if (preset === 'inbound-chain') {
      const ibTag = presetInboundTag.value || workerInbounds.value[0]?.tag;
      if (!ibTag) {
        setFlash('当前子节点暂无入站，请先创建入站', true);
        return;
      }
      payload.inboundTag = [ibTag];
      payload.outboundTag = presetOutboundTag.value || 'direct';
    } else if (preset === 'ai-streaming') {
      payload.outboundTag = presetOutboundTag.value || 'direct';
    }
    const res = await request<{ success: boolean; rules?: RoutingRuleSpec[] }>(
      `/api/agent/workers/${encodeURIComponent(wk.id)}/routing`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
    if (res.success && Array.isArray(res.rules)) {
      routingRules.value = res.rules;
      setFlash('已应用分流预设规则并下发配置');
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  } finally {
    savingRouting.value = false;
  }
}

async function addCustomRoutingRule() {
  const wk = selectedWorker.value;
  if (!wk) return;
  savingRouting.value = true;
  try {
    const res = await request<{ success: boolean; rules?: RoutingRuleSpec[] }>(
      `/api/agent/workers/${encodeURIComponent(wk.id)}/routing`,
      {
        method: 'POST',
        body: JSON.stringify({
          remark: customRule.remark.trim() || '自定义路由规则',
          inboundTag: splitCommaList(customRule.inboundTag),
          domain: splitCommaList(customRule.domain),
          ip: splitCommaList(customRule.ip),
          protocol: splitCommaList(customRule.protocol),
          outboundTag: customRule.outboundTag.trim() || 'direct',
        }),
      },
    );
    if (res.success && Array.isArray(res.rules)) {
      routingRules.value = res.rules;
      customRule.remark = '';
      customRule.inboundTag = '';
      customRule.domain = '';
      customRule.ip = '';
      customRule.protocol = '';
      setFlash('已添加路由规则');
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  } finally {
    savingRouting.value = false;
  }
}

async function toggleRoutingRule(rule: RoutingRuleSpec) {
  const wk = selectedWorker.value;
  if (!wk) return;
  try {
    const res = await request<{ success: boolean; rules?: RoutingRuleSpec[] }>(
      `/api/agent/workers/${encodeURIComponent(wk.id)}/routing`,
      {
        method: 'PUT',
        body: JSON.stringify({ rule: { ...rule, enabled: !rule.enabled } }),
      },
    );
    if (res.success && Array.isArray(res.rules)) {
      routingRules.value = res.rules;
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

async function deleteRoutingRule(ruleId: string) {
  const wk = selectedWorker.value;
  if (!wk) return;
  try {
    const res = await request<{ success: boolean; rules?: RoutingRuleSpec[] }>(
      `/api/agent/workers/${encodeURIComponent(wk.id)}/routing/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' },
    );
    if (res.success && Array.isArray(res.rules)) {
      routingRules.value = res.rules;
      setFlash('已删除路由规则');
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  }
}

async function refreshAll() {
  loadingData.value = true;
  try {
    const [wRes, iRes] = await Promise.all([
      request<{ success: boolean; workers?: WorkerInfo[] }>('/api/agent/workers'),
      request<{ success: boolean; inbounds?: InboundSpec[] }>('/api/agent/inbounds'),
    ]);
    workers.value = Array.isArray(wRes.workers) ? wRes.workers : [];
    inbounds.value = Array.isArray(iRes.inbounds) ? iRes.inbounds : [];
    if (!selectedWorkerId.value && workers.value.length > 0) {
      selectedWorkerId.value = workers.value[0].id;
    }
    if (selectedWorker.value) {
      await loadWorkerNetworkConfig(selectedWorker.value.id);
    }
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  } finally {
    loadingData.value = false;
  }
}

function loadAgentInboundsToProbe() {
  const links: string[] = [];
  for (const ib of inbounds.value) {
    for (const c of ib.clients || []) {
      if (c.enable && c.shareLink) links.push(c.shareLink);
    }
  }
  if (links.length === 0) {
    setFlash('当前没有可测速的启用节点', true);
    return;
  }
  probeInput.value = links.join('\n');
}

async function runProbe() {
  const lines = probeInput.value
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    setFlash('请输入至少一行测速目标（节点链接 / host:port / URL）', true);
    return;
  }
  probing.value = true;
  try {
    const res = await request<{ success: boolean; probeCore?: string; results?: ProbeResult[]; error?: string }>(
      '/api/agent/probe',
      {
        method: 'POST',
        body: JSON.stringify({
          targets: lines.map((url, idx) => ({ id: `t-${idx}`, url })),
          timeoutMs: probeMode.value === 'speed' ? 10000 : 5000,
          mode: probeMode.value,
        }),
      },
    );
    probeResults.value = Array.isArray(res.results) ? res.results : [];
    probeCoreEngine.value = res.probeCore || '';
    setFlash(`测速完成：共探测 ${probeResults.value.length} 个目标（引擎：${res.probeCore || 'TCP 降级'}）`);
  } catch (err) {
    setFlash(err instanceof Error ? err.message : String(err), true);
  } finally {
    probing.value = false;
  }
}

onMounted(async () => {
  await loadConfig();
  if (endpoint.value) {
    await refreshAll();
  }
});
</script>

<template>
  <div class="w-full space-y-4">
    <div class="rounded-md border border-line bg-surface p-4 shadow-none flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
      <div class="min-w-0">
        <h1 class="text-lg font-semibold text-fg">Agent 节点引擎</h1>
        <p class="text-xs text-fg-muted mt-1">
          MiSub 面板 → Master Agent（单一真相源）→ 无面板轻量 Worker Agent（免 Docker，全协议/多用户）
        </p>
      </div>
      <div class="flex items-center gap-2 shrink-0">
        <button
          type="button"
          class="inline-flex h-8 px-3 items-center justify-center rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
          :disabled="loadingData"
          @click="refreshAll"
        >
          {{ loadingData ? '刷新中...' : '刷新状态' }}
        </button>
        <button
          type="button"
          class="inline-flex h-8 px-3 items-center justify-center rounded-md border border-line-strong bg-active text-xs font-semibold text-fg hover:bg-hover transition-colors disabled:opacity-50"
          :disabled="workers.length === 0"
          @click="openCreateDrawer"
        >
          + 新建入站
        </button>
      </div>
    </div>

    <div
      v-if="statusMessage"
      class="px-4 py-2.5 rounded-md text-xs border border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
    >
      {{ statusMessage }}
    </div>
    <div
      v-if="errorMessage"
      class="px-4 py-2.5 rounded-md text-xs border border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300"
    >
      {{ errorMessage }}
    </div>

    <!-- 1. Master Agent Connection -->
    <section class="rounded-md border border-line bg-surface p-4 space-y-3 shadow-none">
      <div class="flex items-center justify-between flex-wrap gap-2">
        <h2 class="text-sm font-semibold text-fg">1. Master Agent 连接配置</h2>
        <div class="flex items-center gap-2">
          <span
            v-if="health?.success"
            class="text-xs px-2 py-0.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
          >
            已连通 · v{{ health.version }} · 在线子节点 {{ health.workersOnline }}/{{ health.workersTotal }}
          </span>
          <span
            v-if="health?.success"
            class="text-xs px-2 py-0.5 rounded-md border border-line bg-transparent text-fg-muted"
            :title="health.probeCorePath || '未检测到 sing-box/mihomo，自动使用 TCP 降级探测'"
          >
            测速内核: {{ health.probeCore || 'TCP 降级模式' }}
          </span>
        </div>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-12 gap-3">
        <input
          v-model="endpoint"
          type="text"
          placeholder="Master Agent 地址，如 http://127.0.0.1:18080"
          class="md:col-span-5 px-3 py-2 text-xs rounded-md border border-line bg-bg text-fg focus:border-line-strong focus:outline-none"
        />
        <input
          v-model="token"
          type="password"
          :placeholder="hasToken ? '已保存 Token（留空保持不变）' : 'Master Token（如 dev-master-token）'"
          class="md:col-span-4 px-3 py-2 text-xs rounded-md border border-line bg-bg text-fg focus:border-line-strong focus:outline-none"
        />
        <div class="md:col-span-3 flex gap-2">
          <button
            type="button"
            class="flex-1 px-3 py-2 text-xs font-medium rounded-md border border-line bg-transparent text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
            :disabled="testingHealth"
            @click="testHealth"
          >
            {{ testingHealth ? '测试中...' : '测试连接' }}
          </button>
          <button
            type="button"
            class="flex-1 px-3 py-2 text-xs font-semibold rounded-md border border-line-strong bg-active text-fg hover:bg-hover transition-colors disabled:opacity-50"
            :disabled="savingConfig"
            @click="saveConfig"
          >
            {{ savingConfig ? '保存中...' : '保存' }}
          </button>
        </div>
      </div>
    </section>

    <!-- 2. Worker Agents -->
    <section class="rounded-md border border-line bg-surface p-4 space-y-3 shadow-none">
      <h2 class="text-sm font-semibold text-fg">
        2. 子节点列表（Worker Agents：{{ onlineWorkers.length }}/{{ workers.length }} 在线）
      </h2>
      <div v-if="workers.length === 0" class="text-xs text-fg-muted py-3">
        暂无注册的子节点。在节点机运行 <code class="px-1 py-0.5 rounded bg-hover">worker-agent</code> 即可自动反向注册。
      </div>
      <div v-else class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        <div
          v-for="wk in workers"
          :key="wk.id"
          class="rounded-md border p-3 bg-bg space-y-1.5 text-xs cursor-pointer transition-colors"
          :class="selectedWorker?.id === wk.id ? 'border-line-strong bg-active/40' : 'border-line hover:border-line-strong'"
          @click="selectWorker(wk.id)"
        >
          <div class="flex items-center justify-between">
            <span class="font-semibold text-fg">{{ wk.name }} ({{ wk.region || 'AUTO' }})</span>
            <span
              :class="
                wk.online
                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                  : 'bg-zinc-500/15 text-fg-muted'
              "
              class="px-2 py-0.5 rounded-full text-[11px]"
            >
              {{ wk.online ? '在线' : '离线' }}
            </span>
          </div>
          <div class="text-fg-muted">ID: {{ wk.id }} · {{ wk.os }}/{{ wk.arch }}</div>
          <div class="text-fg-muted">公网地址: {{ wk.publicHost }}</div>
          <div class="text-fg-muted">
            Xray:
            <span class="text-fg">
              {{ wk.dryRun ? 'Dry-Run (仅下发配置)' : wk.xrayRunning ? '运行中' : wk.xrayInstalled ? '已安装未运行' : '未安装' }}
            </span>
          </div>
          <div class="text-fg-muted">
            配置版本: v{{ wk.appliedVersion }} / v{{ wk.configVersion }} · 入站数: {{ wk.inboundsCount }}
          </div>
          <div v-if="wk.lastError" class="text-rose-500 truncate" :title="wk.lastError">{{ wk.lastError }}</div>
        </div>
      </div>
    </section>

    <!-- 3. Worker Workspace: Inbounds / Outbounds / Routing -->
    <section class="rounded-md border border-line bg-surface p-4 space-y-4 shadow-none">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-3 flex-wrap">
          <h2 class="text-sm font-semibold text-fg">
            3. 节点配置{{ selectedWorker ? `（${selectedWorker.name}）` : '' }}
          </h2>
          <div class="inline-flex rounded-md border border-line bg-bg p-0.5 text-xs gap-0.5">
            <button
              type="button"
              class="px-3 py-1 rounded-md border transition-colors"
              :class="activeWorkerTab === 'inbounds' ? 'bg-active text-fg border-line-strong font-semibold' : 'border-transparent text-fg-muted hover:text-fg hover:bg-hover'"
              @click="activeWorkerTab = 'inbounds'"
            >
              入站列表 ({{ workerInbounds.length }})
            </button>
            <button
              type="button"
              class="px-3 py-1 rounded-md border transition-colors"
              :class="activeWorkerTab === 'outbounds' ? 'bg-active text-fg border-line-strong font-semibold' : 'border-transparent text-fg-muted hover:text-fg hover:bg-hover'"
              @click="activeWorkerTab = 'outbounds'"
            >
              出站列表 ({{ outbounds.length }})
            </button>
            <button
              type="button"
              class="px-3 py-1 rounded-md border transition-colors"
              :class="activeWorkerTab === 'routing' ? 'bg-active text-fg border-line-strong font-semibold' : 'border-transparent text-fg-muted hover:text-fg hover:bg-hover'"
              @click="activeWorkerTab = 'routing'"
            >
              路由规则 ({{ routingRules.length }})
            </button>
          </div>
        </div>
        <button
          v-if="activeWorkerTab === 'inbounds'"
          type="button"
          class="inline-flex h-8 px-3 items-center justify-center text-xs font-semibold rounded-md border border-line-strong bg-active text-fg hover:bg-hover transition-colors disabled:opacity-50"
          :disabled="workers.length === 0"
          @click="openCreateDrawer"
        >
          + 新建入站
        </button>
      </div>

      <!-- TAB 1: Inbounds -->
      <div v-if="activeWorkerTab === 'inbounds'" class="space-y-3">
        <div v-if="workerInbounds.length === 0" class="text-xs text-fg-muted py-4">
          当前节点尚未创建入站。点击右上角「+ 新建入站」即可配置 VLESS / VMess / Trojan / Shadowsocks 与传输安全层。
        </div>

        <div v-else class="space-y-3">
          <div v-for="ib in workerInbounds" :key="ib.id" class="rounded-md border border-line bg-bg overflow-hidden">
          <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
            <div class="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                class="inline-flex h-6 w-6 items-center justify-center rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                @click="toggleExpand(ib.id)"
              >
                <ChevronDown v-if="expandedInboundIds[ib.id]" class="h-3.5 w-3.5" />
                <ChevronRight v-else class="h-3.5 w-3.5" />
              </button>
              <span class="font-semibold text-fg">{{ ib.remark }}</span>
              <span class="px-2 py-0.5 rounded-md border border-line bg-hover text-fg uppercase font-mono text-[11px]">
                {{ ib.protocol }}
              </span>
              <span
                v-if="ib.protocol !== 'shadowsocks'"
                class="px-2 py-0.5 rounded-md border border-line bg-transparent text-fg-muted uppercase font-mono text-[11px]"
              >
                {{ ib.streamSettings?.network || 'tcp' }} · {{ ib.streamSettings?.security || 'none' }}
              </span>
              <span v-else class="px-2 py-0.5 rounded-md border border-line bg-transparent text-fg-muted font-mono text-[11px]">
                {{ ib.method }}
              </span>
              <span class="text-fg-muted">:{{ ib.port }} · Worker: {{ ib.workerId }}</span>
              <span class="text-fg-muted">
                · 用户 {{ (ib.clients || []).filter((c) => c.enable && !isClientExpired(c)).length }}/{{ (ib.clients || []).length }}
              </span>
              <span class="px-2 py-0.5 rounded-md border border-line bg-transparent text-fg font-mono text-[11px]">
                ↑ {{ formatBytes(ib.up) }} / ↓ {{ formatBytes(ib.down) }}
              </span>
            </div>
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="px-2.5 py-1 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                @click="resetInboundTraffic(ib)"
              >
                重置流量
              </button>
              <button
                type="button"
                class="px-2.5 py-1 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                @click="openEditDrawer(ib)"
              >
                编辑 / 加用户
              </button>
              <button
                type="button"
                class="px-2.5 py-1 rounded-md border border-line text-red-500 dark:text-red-400 hover:border-red-500/40 hover:bg-red-500/10 transition-colors"
                @click="deleteInbound(ib.id)"
              >
                删除
              </button>
            </div>
          </div>

          <!-- Expanded Clients Table -->
          <div v-if="expandedInboundIds[ib.id]" class="border-t border-line px-4 py-2.5 bg-surface/40 overflow-x-auto">
            <div v-if="(ib.clients || []).length === 0" class="py-2 text-xs text-fg-muted">
              暂无用户记录，点击右上角「编辑 / 加用户」即可添加或迁移 Client。
            </div>
            <table v-else class="w-full text-left text-xs border-collapse">
              <thead>
                <tr class="text-fg-muted border-b border-line/70">
                  <th class="py-1.5 pr-3">用户备注 (Email)</th>
                  <th class="py-1.5 pr-3">状态</th>
                  <th class="py-1.5 pr-3 min-w-[210px]">流量 (上行 / 下行 / 配额)</th>
                  <th class="py-1.5 pr-3">到期状态</th>
                  <th class="py-1.5 pr-3">MiSub 同步</th>
                  <th class="py-1.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="c in ib.clients || []" :key="c.id || c.email" class="border-b border-line/40 last:border-0">
                  <td class="py-2 pr-3 font-medium text-fg">{{ c.email }}</td>
                  <td class="py-2 pr-3 whitespace-nowrap">
                    <span
                      :class="
                        c.enable && !isClientExpired(c) && !isQuotaExceeded(c)
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-rose-500'
                      "
                    >
                      {{
                        isQuotaExceeded(c)
                          ? '超限停用'
                          : isClientExpired(c)
                            ? '已过期'
                            : c.enable
                              ? '启用中'
                              : '已停用'
                      }}
                    </span>
                  </td>
                  <td class="py-2 pr-3">
                    <div class="flex items-center justify-between gap-2 text-[11px] font-mono">
                      <span class="text-fg">
                        ↑ {{ formatBytes(c.up) }} / ↓ {{ formatBytes(c.down) }}
                      </span>
                      <span class="text-fg-muted">
                        {{ c.totalGB > 0 ? `${formatBytes((c.up || 0) + (c.down || 0))} / ${formatBytes(c.totalGB)}` : `共 ${formatBytes((c.up || 0) + (c.down || 0))} · 不限` }}
                      </span>
                    </div>
                    <div v-if="c.totalGB > 0" class="mt-1 h-1.5 w-full rounded-full bg-hover overflow-hidden">
                      <div
                        class="h-full rounded-full transition-all"
                        :class="
                          getUsagePercent(c) >= 100
                            ? 'bg-rose-500'
                            : getUsagePercent(c) >= 80
                              ? 'bg-amber-500'
                              : 'bg-emerald-500'
                        "
                        :style="{ width: `${getUsagePercent(c)}%` }"
                      />
                    </div>
                  </td>
                  <td class="py-2 pr-3 whitespace-nowrap">
                    <span
                      :class="getExpiryBadge(c.expiryTime).cls"
                      class="px-2 py-0.5 rounded-full text-[11px]"
                      :title="c.expiryTime > 0 ? new Date(c.expiryTime).toLocaleString() : '永不过期'"
                    >
                      {{ getExpiryBadge(c.expiryTime).label }}
                    </span>
                  </td>
                  <td class="py-2 pr-3 whitespace-nowrap">
                    <span :class="c.subSync ? 'text-fg font-medium' : 'text-fg-muted'">
                      {{ c.subSync ? '已开启' : '未开启' }}
                    </span>
                  </td>
                  <td class="py-2 text-right whitespace-nowrap space-x-1.5">
                    <button
                      type="button"
                      class="px-2 py-0.5 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                      @click="copyShareLink(c.shareLink)"
                    >
                      复制链接
                    </button>
                    <button
                      type="button"
                      class="px-2 py-0.5 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                      @click="resetClientTraffic(ib, c)"
                    >
                      重置流量
                    </button>
                    <button
                      type="button"
                      class="px-2 py-0.5 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                      @click="toggleClientEnable(ib, c)"
                    >
                      {{ c.enable ? '停用' : '启用' }}
                    </button>
                    <button
                      type="button"
                      class="px-2 py-0.5 rounded-md border border-line text-red-500 dark:text-red-400 hover:border-red-500/40 hover:bg-red-500/10 transition-colors"
                      @click="deleteSingleClient(ib, c)"
                    >
                      删除
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        </div>
      </div>

      <!-- TAB 2: Outbounds (Direct / Blackhole / Chain Proxy / WARP) -->
      <div v-else-if="activeWorkerTab === 'outbounds'" class="space-y-4 text-xs">
        <div v-if="!selectedWorker" class="text-fg-muted py-4">请先选择或接入一个子节点。</div>
        <template v-else>
          <!-- One-click URI Import -->
          <div class="rounded-md border border-line bg-bg p-3.5 space-y-2.5">
            <div class="flex items-center justify-between">
              <span class="font-semibold text-fg">一键导入落地节点为链式 Outbound（中转 → 落地）</span>
              <button
                type="button"
                class="px-2.5 py-1 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                @click="showManualOutboundForm = !showManualOutboundForm"
              >
                {{ showManualOutboundForm ? '收起手动/WARP表单' : '+ 手动添加 / WARP' }}
              </button>
            </div>
            <div class="grid grid-cols-1 md:grid-cols-12 gap-2.5">
              <input
                v-model="importOutboundUri"
                type="text"
                placeholder="粘贴 vless:// / vmess:// / trojan:// / socks5:// 落地节点链接"
                class="md:col-span-6 px-3 py-2 rounded-md border border-line bg-surface text-fg font-mono focus:border-line-strong focus:outline-none"
              />
              <input
                v-model="importOutboundTag"
                type="text"
                placeholder="Outbound Tag（如 us-exit）"
                class="md:col-span-2 px-3 py-2 rounded-md border border-line bg-surface text-fg focus:border-line-strong focus:outline-none"
              />
              <input
                v-model="importOutboundRemark"
                type="text"
                placeholder="备注（可选）"
                class="md:col-span-2 px-3 py-2 rounded-md border border-line bg-surface text-fg focus:border-line-strong focus:outline-none"
              />
              <button
                type="button"
                class="md:col-span-2 px-3 py-2 rounded-md border border-line-strong bg-active text-fg font-semibold hover:bg-hover transition-colors disabled:opacity-50"
                :disabled="savingOutbound"
                @click="importChainOutbound"
              >
                {{ savingOutbound ? '导入中...' : '导入出站' }}
              </button>
            </div>
            <div class="pt-0.5">
              <Switch v-model="importOutboundDefault" label="设为该节点的默认出口（全局中转落地）" />
            </div>
          </div>

          <!-- Manual / WARP Outbound Form -->
          <div v-if="showManualOutboundForm" class="rounded-md border border-line bg-bg p-3.5 space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-4 gap-2.5 items-center">
              <Select v-model="manualOutbound.protocol" :options="OUTBOUND_PROTOCOL_OPTIONS" size="sm" />
              <input
                v-model="manualOutbound.tag"
                type="text"
                placeholder="Tag（如 warp-out）"
                class="h-8 px-3 rounded-md border border-line bg-surface text-fg focus:border-line-strong focus:outline-none"
              />
              <input
                v-model="manualOutbound.remark"
                type="text"
                placeholder="备注名称"
                class="h-8 px-3 rounded-md border border-line bg-surface text-fg focus:border-line-strong focus:outline-none"
              />
              <div class="px-1">
                <Switch v-model="manualOutbound.isDefault" label="设为默认出站" />
              </div>
            </div>

            <div v-if="manualOutbound.protocol === 'socks'" class="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
              <input v-model="manualOutbound.socksHost" type="text" placeholder="SOCKS 服务器 IP/域名" class="px-3 py-2 rounded-md border border-line bg-surface text-fg" />
              <input v-model.number="manualOutbound.socksPort" type="number" placeholder="端口" class="px-3 py-2 rounded-md border border-line bg-surface text-fg" />
              <input v-model="manualOutbound.socksUser" type="text" placeholder="用户名（可选）" class="px-3 py-2 rounded-md border border-line bg-surface text-fg" />
              <input v-model="manualOutbound.socksPass" type="password" placeholder="密码（可选）" class="px-3 py-2 rounded-md border border-line bg-surface text-fg" />
            </div>

            <div v-if="manualOutbound.protocol === 'wireguard'" class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <input v-model="manualOutbound.wgSecretKey" type="text" placeholder="WireGuard PrivateKey (secretKey)" class="px-3 py-2 rounded-md border border-line bg-surface text-fg font-mono" />
              <input v-model="manualOutbound.wgPeerPublicKey" type="text" placeholder="Peer PublicKey" class="px-3 py-2 rounded-md border border-line bg-surface text-fg font-mono" />
              <input v-model="manualOutbound.wgLocalAddress" type="text" placeholder="本地地址，如 172.16.0.2/32" class="px-3 py-2 rounded-md border border-line bg-surface text-fg font-mono" />
              <input v-model="manualOutbound.wgEndpoint" type="text" placeholder="Endpoint，如 engage.cloudflareclient.com:2408" class="px-3 py-2 rounded-md border border-line bg-surface text-fg font-mono" />
              <input v-model="manualOutbound.wgReserved" type="text" placeholder="WARP Reserved（可选，如 1,2,3）" class="px-3 py-2 rounded-md border border-line bg-surface text-fg font-mono" />
            </div>

            <div class="flex justify-end">
              <button
                type="button"
                class="px-4 py-1.5 rounded-md border border-line-strong bg-active text-fg font-semibold hover:bg-hover transition-colors disabled:opacity-50"
                :disabled="savingOutbound"
                @click="addManualOutbound"
              >
                保存出站
              </button>
            </div>
          </div>

          <!-- Outbounds Table -->
          <div class="overflow-x-auto rounded-md border border-line bg-bg">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b border-line text-fg-muted">
                  <th class="py-2 px-3">Tag</th>
                  <th class="py-2 px-3">协议</th>
                  <th class="py-2 px-3">备注</th>
                  <th class="py-2 px-3">状态</th>
                  <th class="py-2 px-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="ob in outbounds" :key="ob.id || ob.tag" class="border-b border-line/50 last:border-0">
                  <td class="py-2 px-3 font-mono font-semibold text-fg">{{ ob.tag }}</td>
                  <td class="py-2 px-3 uppercase font-mono text-fg">{{ ob.protocol }}</td>
                  <td class="py-2 px-3 text-fg-muted">{{ ob.remark || '-' }}</td>
                  <td class="py-2 px-3">
                    <span
                      v-if="ob.isDefault"
                      class="px-2 py-0.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 text-[11px]"
                    >
                      默认出口
                    </span>
                    <span v-else class="text-fg-muted">备用</span>
                  </td>
                  <td class="py-2 px-3 text-right whitespace-nowrap space-x-2">
                    <button
                      v-if="!ob.isDefault"
                      type="button"
                      class="px-2 py-1 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                      @click="setDefaultOutbound(ob)"
                    >
                      设为默认
                    </button>
                    <button
                      v-if="ob.tag !== 'direct' && ob.tag !== 'blocked'"
                      type="button"
                      class="px-2 py-1 rounded-md border border-line text-red-500 dark:text-red-400 hover:border-red-500/40 hover:bg-red-500/10 transition-colors"
                      @click="deleteOutbound(ob)"
                    >
                      删除
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </div>

      <!-- TAB 3: Routing Rules -->
      <div v-else-if="activeWorkerTab === 'routing'" class="space-y-4 text-xs">
        <div v-if="!selectedWorker" class="text-fg-muted py-4">请先选择或接入一个子节点。</div>
        <template v-else>
          <!-- Presets Bar -->
          <div class="rounded-md border border-line bg-bg p-3.5 space-y-3">
            <div class="font-semibold text-fg">一键分流预设</div>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class="px-3 py-1.5 rounded-md border border-line bg-surface hover:border-line-strong hover:bg-hover text-fg transition-colors"
                :disabled="savingRouting"
                @click="applyRoutingPreset('block-bt-ads')"
              >
                + 屏蔽 BT / 广告
              </button>
              <div class="w-48">
                <Select v-model="presetInboundTag" :options="inboundTagOptions" size="sm" />
              </div>
              <span class="text-fg-muted">→</span>
              <div class="w-44">
                <Select v-model="presetOutboundTag" :options="outboundTagOptions" size="sm" />
              </div>
              <button
                type="button"
                class="px-3 py-1.5 rounded-md border border-line bg-surface hover:border-line-strong hover:bg-hover text-fg transition-colors"
                :disabled="savingRouting"
                @click="applyRoutingPreset('inbound-chain')"
              >
                + 指定入站走该出站
              </button>
              <button
                type="button"
                class="px-3 py-1.5 rounded-md border border-line bg-surface hover:border-line-strong hover:bg-hover text-fg transition-colors"
                :disabled="savingRouting"
                @click="applyRoutingPreset('ai-streaming')"
              >
                + OpenAI / 流媒体走该出站
              </button>
            </div>
          </div>

          <!-- Custom Rule Form -->
          <div class="rounded-md border border-line bg-bg p-3.5 space-y-2.5">
            <div class="font-semibold text-fg">添加自定义路由规则</div>
            <div class="grid grid-cols-1 sm:grid-cols-6 gap-2">
              <input v-model="customRule.remark" type="text" placeholder="规则备注" class="h-8 px-2.5 rounded-md border border-line bg-surface text-fg focus:border-line-strong focus:outline-none" />
              <input v-model="customRule.inboundTag" type="text" placeholder="inboundTag（逗号分隔）" class="h-8 px-2.5 rounded-md border border-line bg-surface text-fg focus:border-line-strong focus:outline-none" />
              <input v-model="customRule.domain" type="text" placeholder="domain（如 geosite:openai）" class="h-8 px-2.5 rounded-md border border-line bg-surface text-fg focus:border-line-strong focus:outline-none" />
              <input v-model="customRule.ip" type="text" placeholder="ip（如 geoip:cn）" class="h-8 px-2.5 rounded-md border border-line bg-surface text-fg focus:border-line-strong focus:outline-none" />
              <Select v-model="customRule.outboundTag" :options="customOutboundTagOptions" size="sm" />
              <button
                type="button"
                class="h-8 px-3 rounded-md border border-line-strong bg-active text-fg font-semibold hover:bg-hover transition-colors disabled:opacity-50"
                :disabled="savingRouting"
                @click="addCustomRoutingRule"
              >
                添加规则
              </button>
            </div>
          </div>

          <!-- Rules List -->
          <div v-if="routingRules.length === 0" class="text-fg-muted py-3">
            当前使用默认兜底规则（屏蔽私有 IP `geoip:private -> blocked`）。上方可快速添加预设或自定义规则。
          </div>
          <div v-else class="overflow-x-auto rounded-md border border-line bg-bg">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b border-line text-fg-muted">
                  <th class="py-2 px-3">备注</th>
                  <th class="py-2 px-3">匹配条件</th>
                  <th class="py-2 px-3">目标出站</th>
                  <th class="py-2 px-3">状态</th>
                  <th class="py-2 px-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in routingRules" :key="r.id" class="border-b border-line/50 last:border-0">
                  <td class="py-2 px-3 font-medium text-fg">{{ r.remark || r.id }}</td>
                  <td class="py-2 px-3 font-mono text-[11px] text-fg-muted space-x-1">
                    <span v-if="r.inboundTag?.length">in:[{{ r.inboundTag.join(',') }}]</span>
                    <span v-if="r.domain?.length">domain:[{{ r.domain.join(',') }}]</span>
                    <span v-if="r.ip?.length">ip:[{{ r.ip.join(',') }}]</span>
                    <span v-if="r.protocol?.length">proto:[{{ r.protocol.join(',') }}]</span>
                  </td>
                  <td class="py-2 px-3 font-mono text-fg font-medium">{{ r.outboundTag }}</td>
                  <td class="py-2 px-3">
                    <span :class="r.enabled ? 'text-emerald-600 dark:text-emerald-400' : 'text-fg-muted'">
                      {{ r.enabled ? '启用' : '停用' }}
                    </span>
                  </td>
                  <td class="py-2 px-3 text-right whitespace-nowrap space-x-2">
                    <button
                      type="button"
                      class="px-2 py-1 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                      @click="toggleRoutingRule(r)"
                    >
                      {{ r.enabled ? '停用' : '启用' }}
                    </button>
                    <button
                      type="button"
                      class="px-2 py-1 rounded-md border border-line text-red-500 dark:text-red-400 hover:border-red-500/40 hover:bg-red-500/10 transition-colors"
                      @click="deleteRoutingRule(r.id)"
                    >
                      删除
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </div>
    </section>

    <!-- 4. Real Probe / Speedtest -->
    <section class="rounded-md border border-line bg-surface p-4 space-y-3 shadow-none">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <h2 class="text-sm font-semibold text-fg">4. 主 Agent 全协议真连接测速 / 落地检测</h2>
          <span v-if="probeCoreEngine" class="text-[11px] px-2 py-0.5 rounded-md border border-line bg-transparent text-fg-muted font-mono">
            {{ probeCoreEngine }}
          </span>
        </div>
        <div class="flex items-center gap-2">
          <div class="w-48">
            <Select v-model="probeMode" :options="PROBE_MODE_OPTIONS" size="sm" aria-label="测速模式" />
          </div>
          <button
            type="button"
            class="inline-flex h-8 px-2.5 items-center justify-center text-xs rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
            @click="loadAgentInboundsToProbe"
          >
            载入已建用户节点
          </button>
        </div>
      </div>
      <textarea
        v-model="probeInput"
        rows="3"
        placeholder="每行一个目标：支持 vless:// / vmess:// / trojan:// / ss:// / hysteria2:// / tuic:// / anytls:// / host:port / https://..."
        class="w-full px-3 py-2 text-xs font-mono rounded-md border border-line bg-bg text-fg focus:border-line-strong focus:outline-none"
      />
      <div class="flex justify-end">
        <button
          type="button"
          class="inline-flex h-8 px-4 items-center justify-center text-xs font-semibold rounded-md border border-line-strong bg-active text-fg hover:bg-hover transition-colors disabled:opacity-50"
          :disabled="probing"
          @click="runProbe"
        >
          {{ probing ? '探测中...' : '开始探测' }}
        </button>
      </div>
      <div v-if="probeResults.length > 0" class="space-y-1.5 text-xs">
        <div
          v-for="(item, idx) in probeResults"
          :key="idx"
          class="flex flex-wrap items-center justify-between gap-3 px-3 py-2 rounded-md border border-line bg-bg"
        >
          <div class="min-w-0 truncate">
            <span class="font-medium text-fg">{{ item.name || item.host || item.url }}</span>
            <span v-if="item.host && item.port" class="text-fg-muted ml-2">({{ item.host }}:{{ item.port }})</span>
            <span v-if="item.exitIp" class="ml-2 px-1.5 py-0.5 rounded-md border border-line bg-hover text-fg font-mono text-[11px]">
              {{ item.country || '?' }} · {{ item.exitIp }} {{ item.asn ? `· ${item.asn}` : '' }}
            </span>
          </div>
          <div class="shrink-0 flex items-center gap-2">
            <span
              class="px-1.5 py-0.5 rounded-md border text-[10px] uppercase"
              :class="item.probeMode === 'core' ? 'border-line-strong bg-active text-fg' : 'border-line bg-transparent text-fg-muted'"
            >
              {{ item.probeMode === 'core' ? item.coreEngine || 'CORE' : 'TCP降级' }}
            </span>
            <span v-if="item.speedMbps" class="font-mono text-sky-600 dark:text-sky-400 font-semibold">
              {{ item.speedMbps }} Mbps
            </span>
            <span
              :class="item.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500'"
              class="font-mono font-semibold"
            >
              {{ item.ok ? `${item.latencyMs} ms` : item.error || 'FAIL' }}
            </span>
          </div>
        </div>
      </div>
    </section>

    <!-- Slide-over Drawer: 3x-ui Style Inbound & Multi-Client Editor -->
    <Teleport to="body">
      <div
        v-if="drawerOpen"
        style="z-index: var(--z-modal)"
        class="fixed inset-0 flex justify-end bg-black/75 backdrop-blur-sm"
        role="dialog"
        aria-modal="true"
        @click="handleBackdropClick"
        @pointerdown.capture="handleBackdropPointerDown"
      >
        <div
          class="modal-surface border-l border-line w-full max-w-2xl h-full flex flex-col overflow-hidden text-fg"
          @click.stop
        >
          <div class="modal-chrome-header flex items-center justify-between px-5 py-4 shrink-0">
            <div>
              <h3 class="text-base font-semibold text-fg">{{ editingInboundId ? '编辑入站配置' : '新建入站配置' }}</h3>
              <p class="text-[11px] text-fg-muted mt-0.5">保存后将生成完整 Xray 配置下发给子节点，并幂等同步勾选的 Client 到 MiSub</p>
            </div>
            <button
              type="button"
              class="px-2.5 py-1 text-xs rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
              @click="drawerOpen = false"
            >
              关闭
            </button>
          </div>

          <div class="modal-scrollbar grow min-h-0 overflow-y-auto overscroll-contain px-5 py-4 space-y-5 text-xs">
          <!-- Basic -->
          <div class="space-y-3">
            <h4 class="font-semibold text-fg">基础配置</h4>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <span class="block text-fg-muted">目标子节点 (Worker)</span>
                <Select v-model="form.workerId" :options="workerOptions" size="sm" />
              </div>
              <label class="space-y-1">
                <span class="block text-fg-muted">入站备注</span>
                <input
                  v-model="form.remark"
                  type="text"
                  placeholder="如 JP-Reality-Main"
                  class="w-full h-8 px-3 rounded-md border border-line bg-bg text-fg focus:border-line-strong focus:outline-none"
                />
              </label>
              <div class="space-y-1">
                <span class="block text-fg-muted">协议 (Protocol)</span>
                <Select v-model="form.protocol" :options="INBOUND_PROTOCOL_OPTIONS" size="sm" />
              </div>
              <div class="grid grid-cols-2 gap-2">
                <label class="space-y-1">
                  <span class="block text-fg-muted">端口</span>
                  <input
                    v-model.number="form.port"
                    type="number"
                    min="1"
                    max="65535"
                    class="w-full h-8 px-3 rounded-md border border-line bg-bg text-fg focus:border-line-strong focus:outline-none"
                  />
                </label>
                <label class="space-y-1">
                  <span class="block text-fg-muted">监听地址</span>
                  <input
                    v-model="form.listen"
                    type="text"
                    class="w-full h-8 px-3 rounded-md border border-line bg-bg text-fg focus:border-line-strong focus:outline-none"
                  />
                </label>
              </div>
            </div>

            <div v-if="form.protocol === 'shadowsocks'" class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <span class="block text-fg-muted">加密方式 (Method)</span>
                <Select v-model="form.method" :options="SS_METHOD_OPTIONS" size="sm" />
              </div>
              <label class="space-y-1">
                <span class="block text-fg-muted">服务端密码（留空自动生成）</span>
                <input
                  v-model="form.password"
                  type="text"
                  placeholder="SS2022 自动生成 Base64 PSK"
                  class="w-full h-8 px-3 rounded-md border border-line bg-bg text-fg font-mono focus:border-line-strong focus:outline-none"
                />
              </label>
            </div>

            <div class="flex flex-wrap items-center gap-6 pt-1">
              <Switch v-model="form.enabled" label="启用该入站" />
              <Switch v-model="form.sniffingEnabled" label="开启流量嗅探 (http/tls/quic/fakedns)" />
            </div>
          </div>

          <!-- Transport -->
          <div v-if="supportsStream" class="space-y-3 border-t border-line pt-4">
            <h4 class="font-semibold text-fg">传输层 (Transport)</h4>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <span class="block text-fg-muted">传输协议 (Network)</span>
                <Select v-model="form.network" :options="NETWORK_OPTIONS" size="sm" />
              </div>
              <div class="space-y-1">
                <span class="block text-fg-muted">安全层 (Security)</span>
                <Select v-model="form.security" :options="SECURITY_OPTIONS" size="sm" />
              </div>
            </div>

            <!-- WS -->
            <div v-if="form.network === 'ws'" class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label class="space-y-1">
                <span class="block text-fg-muted">WS Path</span>
                <input v-model="form.wsPath" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-bg text-fg focus:border-line-strong focus:outline-none" />
              </label>
              <label class="space-y-1">
                <span class="block text-fg-muted">WS Host</span>
                <input v-model="form.wsHost" type="text" placeholder="可选" class="w-full h-8 px-3 rounded-md border border-line bg-bg text-fg focus:border-line-strong focus:outline-none" />
              </label>
            </div>

            <!-- gRPC -->
            <div v-if="form.network === 'grpc'" class="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
              <label class="space-y-1">
                <span class="block text-fg-muted">gRPC ServiceName</span>
                <input v-model="form.grpcServiceName" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-bg text-fg focus:border-line-strong focus:outline-none" />
              </label>
              <div class="pb-1">
                <Switch v-model="form.grpcMultiMode" label="启用 MultiMode" />
              </div>
            </div>

            <!-- XHTTP -->
            <div v-if="form.network === 'xhttp'" class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label class="space-y-1">
                <span class="block text-fg-muted">XHTTP Path</span>
                <input v-model="form.xhttpPath" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-bg text-fg focus:border-line-strong focus:outline-none" />
              </label>
              <label class="space-y-1">
                <span class="block text-fg-muted">XHTTP Host</span>
                <input v-model="form.xhttpHost" type="text" placeholder="可选" class="w-full h-8 px-3 rounded-md border border-line bg-bg text-fg focus:border-line-strong focus:outline-none" />
              </label>
              <div class="space-y-1">
                <span class="block text-fg-muted">XHTTP Mode</span>
                <Select v-model="form.xhttpMode" :options="[...XHTTP_MODE_OPTIONS]" size="sm" />
              </div>
            </div>
          </div>

          <!-- Security: TLS -->
          <div v-if="supportsStream && form.security === 'tls'" class="space-y-3 border-t border-line pt-4">
            <h4 class="font-semibold text-fg">TLS 设置</h4>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label class="space-y-1">
                <span class="text-fg-muted">ServerName (SNI)</span>
                <input v-model="form.tlsServerName" type="text" placeholder="example.com" class="w-full px-3 py-2 rounded-md border border-line bg-bg text-fg" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">ALPN（逗号分隔）</span>
                <input v-model="form.tlsAlpn" type="text" class="w-full px-3 py-2 rounded-md border border-line bg-bg text-fg" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">证书路径 (CertFile)</span>
                <input v-model="form.tlsCertFile" type="text" placeholder="/etc/ssl/cert.pem" class="w-full px-3 py-2 rounded-md border border-line bg-bg text-fg font-mono" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">私钥路径 (KeyFile)</span>
                <input v-model="form.tlsKeyFile" type="text" placeholder="/etc/ssl/key.pem" class="w-full px-3 py-2 rounded-md border border-line bg-bg text-fg font-mono" />
              </label>
            </div>
          </div>

          <!-- Security: REALITY -->
          <div v-if="supportsStream && form.security === 'reality'" class="space-y-3 border-t border-line pt-4">
            <div class="flex items-center justify-between">
              <h4 class="font-semibold text-fg">REALITY 设置</h4>
              <button
                type="button"
                class="px-2.5 py-1 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
                :disabled="generatingKeys"
                @click="generateRealityKeys"
              >
                {{ generatingKeys ? '生成中...' : '一键生成密钥对' }}
              </button>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label class="space-y-1">
                <span class="text-fg-muted">回落目标 (Dest)</span>
                <input v-model="form.realityDest" type="text" class="w-full px-3 py-2 rounded-md border border-line bg-bg text-fg" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">ServerNames (SNI，逗号分隔)</span>
                <input v-model="form.realityServerNames" type="text" class="w-full px-3 py-2 rounded-md border border-line bg-bg text-fg" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">PrivateKey（留空自动生成）</span>
                <input v-model="form.realityPrivateKey" type="text" class="w-full px-3 py-2 rounded-md border border-line bg-bg text-fg font-mono" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">PublicKey（留空自动生成）</span>
                <input v-model="form.realityPublicKey" type="text" class="w-full px-3 py-2 rounded-md border border-line bg-bg text-fg font-mono" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">ShortIds（逗号分隔）</span>
                <div class="flex gap-1.5">
                  <input v-model="form.realityShortIds" type="text" placeholder="留空自动生成" class="flex-1 px-3 py-2 rounded-md border border-line bg-bg text-fg font-mono" />
                  <button
                    type="button"
                    class="px-2.5 py-2 rounded border border-line hover:bg-hover text-fg shrink-0"
                    @click="generateRandomShortId"
                  >
                    随机
                  </button>
                </div>
              </label>
              <div class="grid grid-cols-2 gap-2">
                <div class="space-y-1">
                  <span class="block text-fg-muted">Fingerprint</span>
                  <Select v-model="form.realityFingerprint" :options="FINGERPRINT_OPTIONS" size="sm" />
                </div>
                <label class="space-y-1">
                  <span class="block text-fg-muted">SpiderX</span>
                  <input v-model="form.realitySpiderX" type="text" class="w-full h-8 px-2.5 rounded-md border border-line bg-bg text-fg focus:border-line-strong focus:outline-none" />
                </label>
              </div>
            </div>
          </div>

          <!-- Clients -->
          <div class="space-y-3 border-t border-line pt-4">
            <div class="flex items-center justify-between">
              <h4 class="font-semibold text-fg">多用户列表 (Clients · {{ form.clients.length }})</h4>
              <button
                type="button"
                class="px-2.5 py-1 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                @click="addClientRow"
              >
                + 添加用户
              </button>
            </div>

            <div
              v-for="(c, idx) in form.clients"
              :key="c.id || idx"
              class="rounded-md border border-line bg-bg p-3 space-y-2.5"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-medium text-fg">用户 #{{ idx + 1 }}</span>
                <div class="flex flex-wrap items-center gap-4">
                  <Switch v-model="c.enable" label="启用" />
                  <Switch v-model="c.subSync" label="同步 MiSub" />
                  <button
                    v-if="form.clients.length > 1"
                    type="button"
                    class="text-red-500 dark:text-red-400 hover:underline"
                    @click="removeClientRow(idx)"
                  >
                    移除
                  </button>
                </div>
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <label class="space-y-1">
                  <span class="block text-fg-muted">备注 / Email</span>
                  <input v-model="c.email" type="text" class="w-full h-8 px-2.5 rounded-md border border-line bg-surface text-fg focus:border-line-strong focus:outline-none" />
                </label>
                <label class="space-y-1">
                  <span class="block text-fg-muted">{{ usesUUID ? 'UUID（留空自动生成）' : '密码（留空自动生成）' }}</span>
                  <div class="flex gap-1.5">
                    <input
                      v-if="usesUUID"
                      v-model="c.uuid"
                      type="text"
                      class="flex-1 h-8 px-2.5 rounded-md border border-line bg-surface text-fg font-mono focus:border-line-strong focus:outline-none"
                    />
                    <input
                      v-else
                      v-model="c.password"
                      type="text"
                      class="flex-1 h-8 px-2.5 rounded-md border border-line bg-surface text-fg font-mono focus:border-line-strong focus:outline-none"
                    />
                    <button
                      type="button"
                      class="h-8 px-2.5 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors shrink-0"
                      @click="generateClientCredential(idx)"
                    >
                      随机
                    </button>
                  </div>
                </label>
                <label class="space-y-1">
                  <span class="block text-fg-muted">到期时间（留空永不过期）</span>
                  <input v-model="c.expiryLocal" type="datetime-local" class="w-full h-8 px-2.5 rounded-md border border-line bg-surface text-fg focus:border-line-strong focus:outline-none" />
                </label>
                <div class="grid grid-cols-2 gap-2">
                  <label class="space-y-1">
                    <span class="block text-fg-muted">流量上限 (GB, 0=不限)</span>
                    <input v-model.number="c.totalGBInput" type="number" min="0" step="1" class="w-full h-8 px-2.5 rounded-md border border-line bg-surface text-fg focus:border-line-strong focus:outline-none" />
                  </label>
                  <div v-if="form.protocol === 'vless' && form.network === 'tcp'" class="space-y-1">
                    <span class="block text-fg-muted">Flow</span>
                    <Select v-model="c.flow" :options="FLOW_OPTIONS" size="sm" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

          <div class="modal-chrome-footer flex items-center justify-end gap-2.5 px-5 py-3.5 shrink-0">
            <button
              type="button"
              class="px-4 py-2 text-xs font-medium rounded-md border border-line bg-transparent text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
              @click="drawerOpen = false"
            >
              取消
            </button>
            <button
              type="button"
              class="px-5 py-2 text-xs font-semibold rounded-md bg-accent text-accent-fg border border-accent hover:opacity-90 transition-opacity disabled:opacity-50"
              :disabled="savingInbound"
              @click="submitInbound"
            >
              {{ savingInbound ? '保存并下发中...' : '保存并同步节点' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>
