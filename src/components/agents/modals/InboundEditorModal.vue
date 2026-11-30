<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { request } from '@/lib/http.js';
import Select from '@/components/ui/Select.vue';
import Switch from '@/components/ui/Switch.vue';
import Modal from '@/components/ui/Modal.vue';
import {
  BYTES_PER_GB,
  FINGERPRINT_OPTIONS,
  FLOW_OPTIONS,
  HY2_OBFS_OPTIONS,
  INBOUND_PROTOCOL_OPTIONS,
  NETWORK_OPTIONS,
  PROTOCOL_CAPABILITIES,
  SECURITY_OPTIONS,
  SS_METHOD_OPTIONS,
  TUIC_CC_OPTIONS,
  XHTTP_MODE_OPTIONS,
  formatPublicHost,
  fromDatetimeLocal,
  splitCommaList,
  toDatetimeLocal,
} from '../constants.js';
import type {
  ClientSpec,
  EditableClient,
  InboundModalTab,
  InboundSpec,
  ProtocolName,
  StreamSettings,
  WorkerInfo,
} from '../types.js';

const props = defineProps<{
  show: boolean;
  editingInbound: InboundSpec | null;
  cloningInbound?: InboundSpec | null;
  workers: WorkerInfo[];
  defaultWorkerId: string;
  inboundsCount: number;
  hideIp?: boolean;
}>();

const emit = defineEmits<{
  'update:show': [value: boolean];
  saved: [inboundId: string | undefined, message: string];
  'refresh-workers': [];
  'open-cloudflare-certs': [];
  flash: [message: string, isError?: boolean];
}>();

const activeModalTab = ref<InboundModalTab>('basic');
const savingInbound = ref(false);
const generatingKeys = ref(false);
const selectedTlsCertDomain = ref('');
const issueCertDomain = ref('');
const issueCertEmail = ref('');
const issuingCert = ref(false);

const form = reactive({
  workerId: '',
  remark: '',
  protocol: 'vless' as ProtocolName,
  port: 24443,
  listen: '0.0.0.0',
  shareHost: '',
  sharePort: 0,
  enabled: true,
  sniMux: false,
  totalGBInput: 0,
  expiryLocal: '',
  method: '2022-blake3-aes-128-gcm',
  password: '',
  sniffingEnabled: true,
  network: 'tcp' as 'tcp' | 'ws' | 'grpc' | 'xhttp' | 'httpupgrade' | 'udp',
  security: 'reality' as 'none' | 'tls' | 'reality',
  wsPath: '/',
  wsHost: '',
  grpcServiceName: 'grpc',
  grpcMultiMode: false,
  xhttpPath: '/',
  xhttpHost: '',
  xhttpMode: 'auto' as 'auto' | 'packet-up' | 'stream-up' | 'stream-one',
  httpupgradePath: '/',
  httpupgradeHost: '',
  tlsServerName: '',
  tlsAlpn: 'h2,http/1.1',
  tlsCertFile: '',
  tlsKeyFile: '',
  tlsAllowInsecure: true,
  realityDest: 'www.microsoft.com:443',
  realityServerNames: 'www.microsoft.com',
  realityPrivateKey: '',
  realityPublicKey: '',
  realityShortIds: '',
  realityFingerprint: 'chrome',
  realitySpiderX: '/',
  hy2UpMbps: 0,
  hy2DownMbps: 0,
  hy2ObfsType: '' as '' | 'salamander',
  hy2ObfsPassword: '',
  hy2IgnoreClientBandwidth: false,
  hy2PortHopping: '',
  tuicCongestionControl: 'bbr' as 'bbr' | 'cubic' | 'new_reno',
  tuicZeroRttHandshake: false,
  relayTargetWorkerId: '',
  clients: [] as EditableClient[],
});

const currentCap = computed(() => PROTOCOL_CAPABILITIES[form.protocol] || PROTOCOL_CAPABILITIES.vless);
const usesUUID = computed(() => currentCap.value.usesUUID);
const usesPassword = computed(() => currentCap.value.usesPassword);
const allowedSecurityOptions = computed(() =>
  SECURITY_OPTIONS.filter((opt) =>
    currentCap.value.allowedSecurities.includes(opt.value as 'none' | 'tls' | 'reality'),
  ),
);

const modalTabs = computed<Array<{ id: InboundModalTab; label: string }>>(() => {
  const tabs: Array<{ id: InboundModalTab; label: string }> = [{ id: 'basic', label: '基础 & 用户' }];
  if (form.protocol === 'shadowsocks') {
    tabs.push({ id: 'protocol', label: 'Shadowsocks 配置' });
  } else if (form.protocol === 'hysteria2') {
    tabs.push({ id: 'protocol', label: 'Hysteria2 参数' });
  } else if (form.protocol === 'tuic') {
    tabs.push({ id: 'protocol', label: 'TUIC 参数' });
  }
  if (currentCap.value.canTransport) {
    tabs.push({ id: 'transport', label: '传输层' });
  }
  if (currentCap.value.canSecurity) {
    tabs.push({ id: 'security', label: '安全 / TLS' });
  }
  if (currentCap.value.canSniffing) {
    tabs.push({ id: 'sniffing', label: 'Sniffing 嗅探' });
  }
  tabs.push({ id: 'advanced', label: '高级与中转' });
  return tabs;
});

watch(
  () => form.protocol,
  (proto) => {
    const cap = PROTOCOL_CAPABILITIES[proto];
    if (!modalTabs.value.some((t) => t.id === activeModalTab.value)) {
      activeModalTab.value = 'basic';
    }
    if (!cap.allowedSecurities.includes(form.security)) {
      form.security = cap.defaultSecurity;
    }
    if (proto === 'hysteria2' || proto === 'tuic') {
      form.network = 'udp';
      form.security = 'tls';
      if (!form.tlsAlpn.trim() || form.tlsAlpn === 'h2,http/1.1') {
        form.tlsAlpn = 'h3';
      }
      if (!form.tlsCertFile.trim() && !form.tlsKeyFile.trim()) {
        form.tlsAllowInsecure = true;
      }
    } else if (proto === 'anytls') {
      form.network = 'tcp';
      form.security = 'tls';
      if (!form.tlsAlpn.trim() || form.tlsAlpn === 'h3') {
        form.tlsAlpn = 'h2,http/1.1';
      }
      if (!form.tlsCertFile.trim() && !form.tlsKeyFile.trim()) {
        form.tlsAllowInsecure = true;
      }
    } else if (form.network === 'udp') {
      form.network = 'tcp';
    }
  },
);

const workerOptions = computed(() =>
  props.workers.map((wk) => ({
    value: wk.id,
    label: `${wk.name} (${formatPublicHost(wk.publicHost, Boolean(props.hideIp))})`,
  })),
);
const formWorker = computed(() => props.workers.find((wk) => wk.id === form.workerId) || null);
const formWorkerCertOptions = computed(() => [
  { value: '', label: '手动填写证书路径' },
  ...(formWorker.value?.certs || []).map((c) => ({
    value: c.domain,
    label: `${c.domain}（剩余 ${c.daysLeft} 天）`,
  })),
]);
const relayTargetOptions = computed(() => [
  { value: '', label: '默认出口（直连 / 节点默认）' },
  ...props.workers
    .filter((wk) => wk.id !== form.workerId)
    .map((wk) => ({
      value: wk.id,
      label: `转发至 ${wk.name} (${wk.online ? '在线' : '离线'} · ${formatPublicHost(wk.publicHost, Boolean(props.hideIp))})`,
    })),
]);

function createEmptyClient(index = 1): EditableClient {
  return {
    email: `user-${index}`,
    uuid: '',
    password: '',
    flow: form.protocol === 'vless' && form.network === 'tcp' && form.security === 'reality' ? 'xtls-rprx-vision' : '',
    enable: true,
    expiryLocal: '',
    totalGBInput: 0,
    resetDay: 0,
    maxOnlineIps: 0,
    subSync: true,
  };
}

function populateFormFromInbound(ib: InboundSpec, isClone: boolean) {
  form.workerId = isClone ? (props.defaultWorkerId || ib.workerId || props.workers[0]?.id || '') : ib.workerId;
  form.remark = isClone ? (ib.remark ? `${ib.remark}-copy` : '') : ib.remark;
  form.protocol = ib.protocol;
  form.port = isClone
    ? (ib.port < 65535 ? ib.port + 1 : 24443 + props.inboundsCount)
    : ib.port;
  form.listen = ib.listen || '0.0.0.0';
  form.shareHost = ib.shareHost || '';
  form.sharePort = ib.sharePort || 0;
  form.enabled = ib.enabled !== false;
  form.sniMux = Boolean(ib.sniMux);
  form.totalGBInput = ib.totalGB ? Number((ib.totalGB / BYTES_PER_GB).toFixed(2)) : 0;
  form.expiryLocal = toDatetimeLocal(ib.expiryTime || 0);
  form.method = ib.method || '2022-blake3-aes-128-gcm';
  form.password = isClone ? '' : (ib.password || '');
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
  form.httpupgradePath = ss.httpupgradeSettings?.path || '/';
  form.httpupgradeHost = ss.httpupgradeSettings?.host || '';

  form.tlsServerName = ss.tlsSettings?.serverName || '';
  form.tlsAlpn = (
    ss.tlsSettings?.alpn || (ib.protocol === 'hysteria2' || ib.protocol === 'tuic' ? ['h3'] : ['h2', 'http/1.1'])
  ).join(',');
  form.tlsCertFile = ss.tlsSettings?.certFile || '';
  form.tlsKeyFile = ss.tlsSettings?.keyFile || '';
  form.tlsAllowInsecure = Boolean(ss.tlsSettings?.allowInsecure);
  selectedTlsCertDomain.value =
    (props.workers.find((w) => w.id === form.workerId)?.certs || []).find((c) => c.certFile === form.tlsCertFile)
      ?.domain || '';
  issueCertDomain.value = form.tlsServerName;

  form.realityDest = ss.realitySettings?.dest || 'www.microsoft.com:443';
  form.realityServerNames = (ss.realitySettings?.serverNames || ['www.microsoft.com']).join(',');
  form.realityPrivateKey = isClone ? '' : (ss.realitySettings?.privateKey || '');
  form.realityPublicKey = isClone ? '' : (ss.realitySettings?.publicKey || '');
  form.realityShortIds = isClone ? '' : (ss.realitySettings?.shortIds || []).join(',');
  form.realityFingerprint = ss.realitySettings?.fingerprint || 'chrome';
  form.realitySpiderX = ss.realitySettings?.spiderX || '/';

  form.hy2UpMbps = ib.hysteria2Settings?.upMbps || 0;
  form.hy2DownMbps = ib.hysteria2Settings?.downMbps || 0;
  form.hy2ObfsType = ib.hysteria2Settings?.obfsType || '';
  form.hy2ObfsPassword = ib.hysteria2Settings?.obfsPassword || '';
  form.hy2IgnoreClientBandwidth = Boolean(ib.hysteria2Settings?.ignoreClientBandwidth);
  form.hy2PortHopping = ib.hysteria2Settings?.portHopping || '';

  form.tuicCongestionControl = ib.tuicSettings?.congestionControl || 'bbr';
  form.tuicZeroRttHandshake = Boolean(ib.tuicSettings?.zeroRttHandshake);
  form.relayTargetWorkerId = isClone ? '' : (ib.relayTargetWorkerId || '');

  form.clients = (ib.clients || []).map((c) => ({
    id: isClone ? undefined : c.id,
    email: c.email || '',
    uuid: isClone ? '' : (c.uuid || ''),
    password: isClone ? '' : (c.password || ''),
    flow: c.flow || '',
    enable: c.enable !== false,
    expiryLocal: toDatetimeLocal(c.expiryTime),
    totalGBInput: c.totalGB ? Number((c.totalGB / BYTES_PER_GB).toFixed(2)) : 0,
    resetDay: c.resetDay || 0,
    maxOnlineIps: c.maxOnlineIps || 0,
    subSync: c.subSync !== false,
    shareLink: isClone ? undefined : c.shareLink,
  }));
  if (form.clients.length === 0) {
    form.clients = [createEmptyClient(1)];
  }
}

function initForm() {
  activeModalTab.value = 'basic';
  const ib = props.editingInbound;
  if (ib) {
    populateFormFromInbound(ib, false);
    return;
  }
  if (props.cloningInbound) {
    populateFormFromInbound(props.cloningInbound, true);
    return;
  }

  form.workerId = props.defaultWorkerId || props.workers[0]?.id || '';
  form.remark = '';
  form.protocol = 'vless';
  form.port = 24443 + props.inboundsCount;
  form.listen = '0.0.0.0';
  form.shareHost = '';
  form.sharePort = 0;
  form.enabled = true;
  form.sniMux = false;
  form.hy2PortHopping = '';
  form.totalGBInput = 0;
  form.expiryLocal = '';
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
  form.httpupgradePath = '/';
  form.httpupgradeHost = '';
  form.tlsServerName = '';
  form.tlsAlpn = 'h2,http/1.1';
  form.tlsCertFile = '';
  form.tlsKeyFile = '';
  form.tlsAllowInsecure = true;
  selectedTlsCertDomain.value = '';
  issueCertDomain.value = '';
  form.realityDest = 'www.microsoft.com:443';
  form.realityServerNames = 'www.microsoft.com';
  form.realityPrivateKey = '';
  form.realityPublicKey = '';
  form.realityShortIds = '';
  form.realityFingerprint = 'chrome';
  form.realitySpiderX = '/';
  form.hy2UpMbps = 0;
  form.hy2DownMbps = 0;
  form.hy2ObfsType = '';
  form.hy2ObfsPassword = '';
  form.hy2IgnoreClientBandwidth = false;
  form.tuicCongestionControl = 'bbr';
  form.tuicZeroRttHandshake = false;
  form.relayTargetWorkerId = '';
  form.clients = [createEmptyClient(1)];
}

watch(
  () => props.show,
  (open) => {
    if (open) initForm();
  },
);

function addClientRow() {
  form.clients.push(createEmptyClient(form.clients.length + 1));
}

function removeClientRow(index: number) {
  if (form.clients.length <= 1) return;
  form.clients.splice(index, 1);
}

function handleTlsCertSelect(domain: string) {
  selectedTlsCertDomain.value = domain;
  if (!domain) return;
  const cert = (formWorker.value?.certs || []).find((c) => c.domain === domain);
  if (!cert) return;
  if (!cert.domain.startsWith('*.')) {
    form.tlsServerName = cert.domain;
  } else if (!form.tlsServerName.trim() || form.tlsServerName.trim() === 'bing.com') {
    form.tlsServerName = cert.domain.slice(2);
  }
  form.tlsCertFile = cert.certFile;
  form.tlsKeyFile = cert.keyFile;
  form.tlsAllowInsecure = false;
  emit(
    'flash',
    cert.domain.startsWith('*.')
      ? `已填入泛域名证书 ${cert.domain}，请确保下方 ServerName (SNI) 为匹配的具体子域名`
      : `已填入 ${cert.domain} 的 Worker 证书路径`,
  );
}

async function issueWorkerCert() {
  if (!form.workerId) {
    emit('flash', '请先选择目标主机 (Worker)', true);
    return;
  }
  const targetDomain = (issueCertDomain.value || form.tlsServerName).trim();
  if (!targetDomain) {
    emit('flash', '请输入需要申请证书的域名（需已解析到该主机 IP 且 80 端口可达）', true);
    return;
  }
  issuingCert.value = true;
  try {
    const res = await request<{ success: boolean; error?: string }>(
      `/api/agent/workers/${encodeURIComponent(form.workerId)}/certs/issue`,
      {
        method: 'POST',
        body: JSON.stringify({
          domain: targetDomain,
          email: issueCertEmail.value.trim() || undefined,
        }),
      },
    );
    if (!res.success) {
      emit('flash', res.error || '下发证书申请指令失败', true);
      return;
    }
    form.tlsServerName = targetDomain;
    form.tlsCertFile = `./certs/${targetDomain.toLowerCase()}/fullchain.pem`;
    form.tlsKeyFile = `./certs/${targetDomain.toLowerCase()}/privkey.pem`;
    const workerName = formWorker.value?.name || form.workerId;
    emit('flash', `已向 ${workerName} 下发 ACME 证书签发任务（${targetDomain}），请等待数秒后刷新状态`);
    setTimeout(() => {
      emit('refresh-workers');
    }, 5000);
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    issuingCert.value = false;
  }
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
      emit('flash', '已生成 X25519 REALITY 密钥对');
    }
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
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
    emit('flash', err instanceof Error ? err.message : String(err), true);
  }
}

async function generateClientCredential(idx: number, field?: 'uuid' | 'password') {
  try {
    const res = await request<{ success: boolean; uuid: string }>('/api/agent/xray/uuid');
    if (res.success && res.uuid && form.clients[idx]) {
      const target = field || (usesUUID.value ? 'uuid' : 'password');
      if (target === 'uuid') {
        form.clients[idx].uuid = res.uuid;
      } else {
        form.clients[idx].password = res.uuid;
      }
    }
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  }
}

async function applyInboundPreset(
  preset: 'reality-vision' | 'xhttp-reality' | 'ws-tls-cf' | 'httpupgrade-tls-cf' | 'hysteria2' | 'tuic' | 'anytls',
) {
  const isEdit = Boolean(props.editingInbound);
  if (preset === 'reality-vision') {
    form.protocol = 'vless';
    form.network = 'tcp';
    form.security = 'reality';
    if (!isEdit) form.port = 24443;
    form.realityDest = 'www.microsoft.com:443';
    form.realityServerNames = 'www.microsoft.com';
    form.realityFingerprint = 'chrome';
    form.realitySpiderX = '/';
    for (const c of form.clients) c.flow = 'xtls-rprx-vision';
    if (!form.realityPrivateKey.trim() || !form.realityPublicKey.trim()) {
      await generateRealityKeys();
    }
    emit('flash', '已套用预设：VLESS + REALITY (直连主力)');
  } else if (preset === 'xhttp-reality') {
    form.protocol = 'vless';
    form.network = 'xhttp';
    form.security = 'reality';
    if (!isEdit) form.port = 24444;
    form.xhttpPath = '/xhttp';
    form.xhttpMode = 'auto';
    form.realityDest = 'www.microsoft.com:443';
    form.realityServerNames = 'www.microsoft.com';
    form.realityFingerprint = 'chrome';
    form.realitySpiderX = '/';
    for (const c of form.clients) c.flow = '';
    if (!form.realityPrivateKey.trim() || !form.realityPublicKey.trim()) {
      await generateRealityKeys();
    }
    emit('flash', '已套用预设：VLESS + XHTTP + REALITY');
  } else if (preset === 'ws-tls-cf') {
    form.protocol = 'vless';
    form.network = 'ws';
    form.security = 'tls';
    if (!isEdit) form.port = 443;
    form.wsPath = '/ws';
    form.tlsAlpn = 'http/1.1';
    form.tlsAllowInsecure = false;
    for (const c of form.clients) c.flow = '';
    emit('flash', '已套用预设：VLESS + WS + TLS (过 CF CDN)，请在「安全 / TLS」页签填写域名或申请证书');
  } else if (preset === 'httpupgrade-tls-cf') {
    form.protocol = 'vless';
    form.network = 'httpupgrade';
    form.security = 'tls';
    if (!isEdit) form.port = 443;
    form.httpupgradePath = '/hu';
    form.tlsAlpn = 'http/1.1';
    form.tlsAllowInsecure = false;
    for (const c of form.clients) c.flow = '';
    emit('flash', '已套用预设：VLESS + HTTPUpgrade + TLS (轻量 CDN)，请在「安全 / TLS」页签填写域名或申请证书');
  } else if (preset === 'hysteria2') {
    form.protocol = 'hysteria2';
    form.network = 'udp';
    form.security = 'tls';
    if (!isEdit) form.port = 8443;
    form.tlsServerName = form.tlsServerName || 'bing.com';
    form.tlsAlpn = 'h3';
    form.tlsAllowInsecure = !form.tlsCertFile.trim();
    form.hy2ObfsType = '';
    form.hy2ObfsPassword = '';
    for (const c of form.clients) c.flow = '';
    emit('flash', '已套用预设：Hysteria2 (sing-box UDP QUIC，留空证书将由 Worker 自动签发自签证书)');
  } else if (preset === 'anytls') {
    form.protocol = 'anytls';
    form.network = 'tcp';
    form.security = 'tls';
    if (!isEdit) form.port = 10443;
    form.tlsServerName = form.tlsServerName || 'bing.com';
    form.tlsAlpn = 'h2,http/1.1';
    form.tlsAllowInsecure = !form.tlsCertFile.trim();
    for (const c of form.clients) c.flow = '';
    emit('flash', '已套用预设：AnyTLS (sing-box 抗 TLS-in-TLS 指纹特征，支持与 VLESS 共用 443 SNI 复用)');
  } else {
    form.protocol = 'tuic';
    form.network = 'udp';
    form.security = 'tls';
    if (!isEdit) form.port = 9443;
    form.tlsServerName = form.tlsServerName || 'bing.com';
    form.tlsAlpn = 'h3';
    form.tlsAllowInsecure = !form.tlsCertFile.trim();
    form.tuicCongestionControl = 'bbr';
    form.tuicZeroRttHandshake = false;
    for (const c of form.clients) c.flow = '';
    emit('flash', '已套用预设：TUIC v5 (sing-box BBR + TLS h3，留空证书自动签发自签证书)');
  }
}

async function submitInbound() {
  if (!form.workerId) {
    emit('flash', '请先选择一台主机（Worker Agent）', true);
    return;
  }
  savingInbound.value = true;
  try {
    const isQuic = form.protocol === 'hysteria2' || form.protocol === 'tuic';
    const streamSettings: StreamSettings = {
      network: isQuic ? 'udp' : form.protocol === 'anytls' ? 'tcp' : currentCap.value.canTransport ? form.network : 'tcp',
      security: currentCap.value.canSecurity ? form.security : 'none',
    };
    if (currentCap.value.canTransport) {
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
      } else if (form.network === 'httpupgrade') {
        streamSettings.httpupgradeSettings = {
          path: form.httpupgradePath.trim() || '/',
          host: form.httpupgradeHost.trim(),
        };
      }
    }
    if (currentCap.value.canSecurity) {
      if (streamSettings.security === 'tls') {
        streamSettings.tlsSettings = {
          serverName: form.tlsServerName.trim(),
          alpn: splitCommaList(form.tlsAlpn),
          certFile: form.tlsCertFile.trim(),
          keyFile: form.tlsKeyFile.trim(),
          allowInsecure: form.tlsAllowInsecure,
        };
      } else if (streamSettings.security === 'reality') {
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
      password: usesPassword.value ? c.password.trim() : undefined,
      flow: currentCap.value.supportsFlow && form.network === 'tcp' ? c.flow.trim() : '',
      enable: c.enable,
      expiryTime: fromDatetimeLocal(c.expiryLocal),
      totalGB: c.totalGBInput > 0 ? Math.round(c.totalGBInput * BYTES_PER_GB) : 0,
      resetDay: Math.max(0, Math.min(28, Math.trunc(Number(c.resetDay) || 0))),
      maxOnlineIps: Math.max(0, Math.trunc(Number(c.maxOnlineIps) || 0)),
      subSync: c.subSync,
    }));

    const payload: Record<string, unknown> = {
      workerId: form.workerId,
      remark: form.remark.trim(),
      protocol: form.protocol,
      port: Number(form.port),
      listen: form.listen.trim() || '0.0.0.0',
      shareHost: form.shareHost.trim(),
      sharePort: Number(form.sharePort) > 0 ? Number(form.sharePort) : 0,
      enabled: form.enabled,
      sniMux: Boolean(form.sniMux),
      totalGB: form.totalGBInput > 0 ? Math.round(form.totalGBInput * BYTES_PER_GB) : 0,
      expiryTime: fromDatetimeLocal(form.expiryLocal),
      method: form.protocol === 'shadowsocks' ? form.method : undefined,
      password: form.protocol === 'shadowsocks' ? form.password.trim() : undefined,
      streamSettings,
      sniffing: {
        enabled: currentCap.value.canSniffing ? form.sniffingEnabled : false,
        destOverride: ['http', 'tls', 'quic', 'fakedns'],
      },
      relayTargetWorkerId: form.relayTargetWorkerId || '',
      clients: clientsPayload,
    };
    if (form.protocol === 'hysteria2') {
      payload.hysteria2Settings = {
        upMbps: Number(form.hy2UpMbps) || 0,
        downMbps: Number(form.hy2DownMbps) || 0,
        obfsType: form.hy2ObfsType || '',
        obfsPassword: form.hy2ObfsType === 'salamander' ? form.hy2ObfsPassword.trim() : '',
        ignoreClientBandwidth: form.hy2IgnoreClientBandwidth,
        portHopping: form.hy2PortHopping.trim(),
      };
    } else if (form.protocol === 'tuic') {
      payload.tuicSettings = {
        congestionControl: form.tuicCongestionControl || 'bbr',
        zeroRttHandshake: form.tuicZeroRttHandshake,
      };
    }

    const editId = props.editingInbound?.id;
    const url = editId ? `/api/agent/inbounds/${encodeURIComponent(editId)}` : '/api/agent/inbounds';
    const method = editId ? 'PUT' : 'POST';

    const res = await request<{
      success: boolean;
      inbound?: InboundSpec;
      syncedCount?: number;
      relay?: { targetWorkerName?: string; outboundTag?: string };
      error?: string;
    }>(url, { method, body: JSON.stringify(payload) });

    if (res.success) {
      const relayMsg = res.relay
        ? `；已自动编排中转 → ${res.relay.targetWorkerName || form.relayTargetWorkerId}（${res.relay.outboundTag}）`
        : '';
      const msg = `${editId ? '入站已更新' : '入站已创建'}并推送给目标主机（同步 MiSub 节点 ${res.syncedCount ?? 0} 条${relayMsg}）`;
      emit('update:show', false);
      emit('saved', res.inbound?.id, msg);
    } else {
      emit('flash', res.error || '保存入站失败', true);
    }
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    savingInbound.value = false;
  }
}
</script>

<template>
  <Modal
    :show="show"
    size="4xl"
    :confirm-text="savingInbound ? '保存并下发中...' : '保存并同步节点'"
    :confirm-loading="savingInbound"
    cancel-text="取消"
    @update:show="(val) => emit('update:show', val)"
    @confirm="submitInbound"
  >
    <template #title>
      <div class="space-y-2.5">
        <div>
          <h3 class="text-base font-semibold text-fg">
            {{
              editingInbound
                ? '编辑入站配置'
                : cloningInbound
                  ? `克隆入站配置（基于 ${cloningInbound.remark}）`
                  : '新建入站配置'
            }}
          </h3>
          <p class="text-xs text-fg-muted mt-0.5">
            按协议能力动态组织配置页签 · 保存后自动生成 Xray / sing-box 配置并幂等同步节点至 MiSub
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-[11px] text-fg-muted mr-1">快捷预设:</span>
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center justify-center whitespace-nowrap rounded-md border border-line bg-inset text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
            :disabled="generatingKeys"
            @click="applyInboundPreset('reality-vision')"
          >
            VLESS + REALITY
          </button>
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center justify-center whitespace-nowrap rounded-md border border-line bg-inset text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
            :disabled="generatingKeys"
            @click="applyInboundPreset('xhttp-reality')"
          >
            VLESS + XHTTP + REALITY
          </button>
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center justify-center whitespace-nowrap rounded-md border border-line bg-inset text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
            @click="applyInboundPreset('ws-tls-cf')"
          >
            VLESS + WS + TLS (CDN)
          </button>
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center justify-center whitespace-nowrap rounded-md border border-line bg-inset text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
            @click="applyInboundPreset('httpupgrade-tls-cf')"
          >
            VLESS + HTTPUpgrade + TLS
          </button>
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center justify-center whitespace-nowrap rounded-md border border-line bg-inset text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
            @click="applyInboundPreset('hysteria2')"
          >
            Hysteria2 (sing-box)
          </button>
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center justify-center whitespace-nowrap rounded-md border border-line bg-inset text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
            @click="applyInboundPreset('tuic')"
          >
            TUIC v5 (sing-box)
          </button>
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center justify-center whitespace-nowrap rounded-md border border-line bg-inset text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
            @click="applyInboundPreset('anytls')"
          >
            AnyTLS (sing-box)
          </button>
        </div>
      </div>
    </template>

    <template #body>
      <div class="space-y-4 text-xs">
        <div
          class="modal-inset-surface inline-flex max-w-full flex-nowrap items-center gap-0.5 overflow-x-auto no-scrollbar rounded-md p-1"
          role="tablist"
        >
          <button
            v-for="tab in modalTabs"
            :key="tab.id"
            type="button"
            role="tab"
            :aria-selected="activeModalTab === tab.id"
            class="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 rounded-sm px-3 py-1 text-xs font-medium transition-all"
            :class="
              activeModalTab === tab.id
                ? 'modal-tab-active text-fg font-semibold'
                : 'text-fg-muted hover:text-fg hover:bg-hover/60'
            "
            @click="activeModalTab = tab.id"
          >
            {{ tab.label }}
          </button>
        </div>

        <!-- TAB: basic -->
        <div v-if="activeModalTab === 'basic'" class="space-y-4">
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div class="space-y-1">
              <span class="block text-fg-muted">目标主机 (Worker)</span>
              <Select v-model="form.workerId" :options="workerOptions" size="sm" />
            </div>
            <label class="space-y-1">
              <span class="block text-fg-muted">入站备注</span>
              <input
                v-model="form.remark"
                type="text"
                placeholder="如 JP-Reality-Main"
                class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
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
                  class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
                />
              </label>
              <label class="space-y-1">
                <span class="block text-fg-muted">监听地址</span>
                <input
                  v-model="form.listen"
                  type="text"
                  class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
                />
              </label>
            </div>
            <label class="space-y-1">
              <span class="block text-fg-muted">分享地址覆盖（可选 · NAT / CDN 域名）</span>
              <input
                v-model="form.shareHost"
                type="text"
                placeholder="留空默认使用主机公网地址"
                class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
              />
            </label>
            <label class="space-y-1">
              <span class="block text-fg-muted">分享端口覆盖（0 = 同监听端口）</span>
              <input
                v-model.number="form.sharePort"
                type="number"
                min="0"
                max="65535"
                placeholder="0"
                class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
              />
            </label>
            <label class="space-y-1">
              <span class="block text-fg-muted">入站总流量限额 (GB, 0=不限)</span>
              <input
                v-model.number="form.totalGBInput"
                type="number"
                min="0"
                step="1"
                class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
              />
            </label>
            <label class="space-y-1">
              <span class="block text-fg-muted">入站到期时间（留空永不过期）</span>
              <input
                v-model="form.expiryLocal"
                type="datetime-local"
                class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
              />
            </label>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-3 pt-1">
            <Switch v-model="form.enabled" label="启用该入站" />
            <span v-if="form.protocol === 'hysteria2' || form.protocol === 'tuic'" class="text-[11px] text-fg-muted">
              该协议将由目标主机上的 <code class="px-1 py-0.5 rounded bg-hover">sing-box</code> 内核按需托管（UDP/QUIC）
            </span>
          </div>

          <div class="space-y-3 border-t border-line pt-4">
            <div class="flex items-center justify-between">
              <h4 class="font-semibold text-fg">多用户列表 (Clients · {{ form.clients.length }})</h4>
              <button
                type="button"
                class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                @click="addClientRow"
              >
                + 添加用户
              </button>
            </div>

            <div
              v-for="(c, idx) in form.clients"
              :key="c.id || idx"
              class="modal-section-card rounded-md p-3.5 space-y-2.5"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-medium text-fg">用户 #{{ idx + 1 }}</span>
                <div class="flex flex-wrap items-center gap-4">
                  <Switch v-model="c.enable" label="启用" />
                  <Switch v-model="c.subSync" label="同步 MiSub" />
                  <button
                    v-if="form.clients.length > 1"
                    type="button"
                    class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-status-danger hover:border-status-danger-border hover:bg-status-danger-bg transition-colors"
                    @click="removeClientRow(idx)"
                  >
                    移除
                  </button>
                </div>
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <label class="space-y-1">
                  <span class="block text-fg-muted">备注 / Email</span>
                  <input v-model="c.email" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
                </label>

                <label v-if="usesUUID" class="space-y-1">
                  <span class="block text-fg-muted">UUID（留空自动生成）</span>
                  <div class="flex gap-1.5">
                    <input
                      v-model="c.uuid"
                      type="text"
                      class="flex-1 h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none"
                    />
                    <button
                      type="button"
                      class="inline-flex h-8 px-2.5 items-center justify-center whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors shrink-0"
                      @click="generateClientCredential(idx, 'uuid')"
                    >
                      随机
                    </button>
                  </div>
                </label>

                <label v-if="usesPassword" class="space-y-1">
                  <span class="block text-fg-muted">密码（留空自动生成）</span>
                  <div class="flex gap-1.5">
                    <input
                      v-model="c.password"
                      type="text"
                      class="flex-1 h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none"
                    />
                    <button
                      type="button"
                      class="inline-flex h-8 px-2.5 items-center justify-center whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors shrink-0"
                      @click="generateClientCredential(idx, 'password')"
                    >
                      随机
                    </button>
                  </div>
                </label>

                <label class="space-y-1">
                  <span class="block text-fg-muted">到期时间（留空永不过期）</span>
                  <input v-model="c.expiryLocal" type="datetime-local" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
                </label>

            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <label class="space-y-1">
                <span class="block text-fg-muted">流量上限 (GB, 0=不限)</span>
                <input v-model.number="c.totalGBInput" type="number" min="0" step="1" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
              </label>
              <label class="space-y-1">
                <span class="block text-fg-muted">每月重置日 (0=关闭)</span>
                <input v-model.number="c.resetDay" type="number" min="0" max="28" step="1" placeholder="1-28" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
              </label>
              <label class="space-y-1">
                <span class="block text-fg-muted">并发 IP 上限 (0=不限)</span>
                <input v-model.number="c.maxOnlineIps" type="number" min="0" step="1" placeholder="0" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
              </label>
              <div v-if="currentCap.supportsFlow && form.network === 'tcp'" class="space-y-1">
                <span class="block text-fg-muted">Flow</span>
                <Select v-model="c.flow" :options="FLOW_OPTIONS" size="sm" />
              </div>
            </div>
              </div>
            </div>
          </div>
        </div>

        <!-- TAB: protocol -->
        <div v-else-if="activeModalTab === 'protocol'" class="space-y-4">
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
                class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none"
              />
            </label>
          </div>

          <div v-else-if="form.protocol === 'hysteria2'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label class="space-y-1">
                <span class="block text-fg-muted">上行带宽限制 (upMbps, 0=不限/BBR)</span>
                <input
                  v-model.number="form.hy2UpMbps"
                  type="number"
                  min="0"
                  class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
                />
              </label>
              <label class="space-y-1">
                <span class="block text-fg-muted">下行带宽限制 (downMbps, 0=不限/BBR)</span>
                <input
                  v-model.number="form.hy2DownMbps"
                  type="number"
                  min="0"
                  class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
                />
              </label>
              <div class="space-y-1">
                <span class="block text-fg-muted">混淆模式 (Obfs)</span>
                <Select v-model="form.hy2ObfsType" :options="HY2_OBFS_OPTIONS" size="sm" />
              </div>
              <label v-if="form.hy2ObfsType === 'salamander'" class="space-y-1">
                <span class="block text-fg-muted">Salamander 混淆密码</span>
                <input
                  v-model="form.hy2ObfsPassword"
                  type="text"
                  placeholder="填写客户端一致的混淆密钥"
                  class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none"
                />
              </label>
              <label class="space-y-1 sm:col-span-2">
                <span class="block text-fg-muted">UDP 端口跳跃范围 (Port Hopping，Linux nftables，可选)</span>
                <input
                  v-model="form.hy2PortHopping"
                  type="text"
                  placeholder="如 20000-30000（抗运营商单端口 UDP 限速，自动写入分享链接 mport=）"
                  class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none"
                />
              </label>
            </div>
            <Switch v-model="form.hy2IgnoreClientBandwidth" label="忽略客户端上报带宽（强制使用服务端 Brutal / BBR 速率控制）" />
          </div>

          <div v-else-if="form.protocol === 'tuic'" class="space-y-3">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <span class="block text-fg-muted">拥塞控制算法 (Congestion Control)</span>
                <Select v-model="form.tuicCongestionControl" :options="TUIC_CC_OPTIONS" size="sm" />
              </div>
              <div class="flex items-end pb-1">
                <Switch v-model="form.tuicZeroRttHandshake" label="开启 0-RTT 握手加速 (Zero-RTT)" />
              </div>
            </div>
          </div>
        </div>

        <!-- TAB: transport -->
        <div v-else-if="activeModalTab === 'transport' && currentCap.canTransport" class="space-y-3">
          <div class="space-y-1 max-w-sm">
            <span class="block text-fg-muted">传输协议 (Network)</span>
            <Select v-model="form.network" :options="NETWORK_OPTIONS" size="sm" />
          </div>

          <div v-if="form.network === 'ws'" class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label class="space-y-1">
              <span class="block text-fg-muted">WS Path</span>
              <input v-model="form.wsPath" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
            </label>
            <label class="space-y-1">
              <span class="block text-fg-muted">WS Host</span>
              <input v-model="form.wsHost" type="text" placeholder="可选" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
            </label>
          </div>

          <div v-else-if="form.network === 'grpc'" class="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
            <label class="space-y-1">
              <span class="block text-fg-muted">gRPC ServiceName</span>
              <input v-model="form.grpcServiceName" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
            </label>
            <div class="pb-1">
              <Switch v-model="form.grpcMultiMode" label="启用 MultiMode" />
            </div>
          </div>

          <div v-else-if="form.network === 'xhttp'" class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label class="space-y-1">
              <span class="block text-fg-muted">XHTTP Path</span>
              <input v-model="form.xhttpPath" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
            </label>
            <label class="space-y-1">
              <span class="block text-fg-muted">XHTTP Host</span>
              <input v-model="form.xhttpHost" type="text" placeholder="可选" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
            </label>
            <div class="space-y-1">
              <span class="block text-fg-muted">XHTTP Mode</span>
              <Select v-model="form.xhttpMode" :options="[...XHTTP_MODE_OPTIONS]" size="sm" />
            </div>
          </div>

          <div v-else-if="form.network === 'httpupgrade'" class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label class="space-y-1">
              <span class="block text-fg-muted">HTTPUpgrade Path</span>
              <input v-model="form.httpupgradePath" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
            </label>
            <label class="space-y-1">
              <span class="block text-fg-muted">HTTPUpgrade Host</span>
              <input v-model="form.httpupgradeHost" type="text" placeholder="可选（CDN 回源域名）" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
            </label>
          </div>

          <p v-else class="text-fg-muted">
            当前使用原生 TCP（Raw）传输，配合 REALITY + Vision 可获得最低协议开销与延迟。
          </p>
        </div>

        <!-- TAB: security -->
        <div v-else-if="activeModalTab === 'security' && currentCap.canSecurity" class="space-y-4">
          <div class="flex flex-wrap items-end justify-between gap-3">
            <div class="space-y-1 w-full max-w-sm">
              <span class="block text-fg-muted">安全层 (Security)</span>
              <Select v-model="form.security" :options="allowedSecurityOptions" size="sm" />
            </div>
            <div v-if="(form.security === 'tls' || form.security === 'reality') && form.network === 'tcp'" class="pb-1">
              <Switch v-model="form.sniMux" label="开启同端口 TCP SNI 复用（多节点共用 443）" />
            </div>
          </div>

          <div v-if="form.security === 'tls'" class="space-y-3 border-t border-line pt-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h4 class="font-semibold text-fg">TLS 设置与 ACME / 自签证书</h4>
              <Switch
                v-if="currentCap.supportsSelfSignedTls"
                v-model="form.tlsAllowInsecure"
                label="允许跳过证书验证 / 自签模式 (allowInsecure)"
              />
            </div>

            <div v-if="currentCap.supportsSelfSignedTls && !form.tlsCertFile.trim()" class="modal-section-card rounded-md p-3.5 text-[11px] text-fg-muted">
              未填写 ACME 证书路径时，目标主机 Worker 将自动在 <code class="px-1 py-0.5 rounded bg-hover">./certs/selfsigned/</code> 生成 ECDSA P-256 自签证书（SNI 默认使用下方 ServerName），开箱即可连接。
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <span class="text-fg-muted">选择已签发证书（Worker 本地）</span>
                <Select
                  :model-value="selectedTlsCertDomain"
                  :options="formWorkerCertOptions"
                  size="sm"
                  @update:model-value="handleTlsCertSelect"
                />
              </div>
              <div class="space-y-1 flex flex-col justify-end">
                <span class="text-[11px] text-fg-muted">
                  {{ (formWorker?.certs?.length || 0) > 0 ? `该主机已有 ${formWorker?.certs?.length} 张托管证书` : '暂无托管证书，可在下方申请或通过 DNS-01 集中签发分发' }}
                </span>
                <button
                  type="button"
                  class="self-start text-[11px] text-sky-600 dark:text-sky-400 hover:underline"
                  @click="emit('open-cloudflare-certs')"
                >
                  打开「域名与证书」进行 Cloudflare DNS-01 / 泛域名签发 →
                </button>
              </div>
            </div>

            <div class="modal-section-card rounded-md p-3.5 space-y-2.5">
              <div class="flex items-center justify-between gap-2">
                <span class="font-medium text-fg">一键申请 Let's Encrypt 证书（HTTP-01 · 80 端口）</span>
                <span class="text-[11px] text-fg-muted font-mono">./certs/{domain}/</span>
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-12 gap-2">
                <input
                  v-model="issueCertDomain"
                  type="text"
                  placeholder="已解析到该主机的域名（如 cdn.example.com）"
                  class="sm:col-span-5 h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
                />
                <input
                  v-model="issueCertEmail"
                  type="email"
                  placeholder="通知邮箱（可选）"
                  class="sm:col-span-4 h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
                />
                <button
                  type="button"
                  class="sm:col-span-3 inline-flex h-8 px-3 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-line-strong bg-active text-xs font-semibold text-fg hover:bg-hover transition-colors disabled:opacity-50"
                  :disabled="issuingCert || !form.workerId"
                  @click="issueWorkerCert"
                >
                  {{ issuingCert ? '签发中...' : '一键申请证书' }}
                </button>
              </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label class="space-y-1">
                <span class="text-fg-muted">ServerName (SNI)</span>
                <input v-model="form.tlsServerName" type="text" placeholder="bing.com" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">ALPN（逗号分隔）</span>
                <input v-model="form.tlsAlpn" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">证书路径 (CertFile，留空自动自签)</span>
                <input v-model="form.tlsCertFile" type="text" placeholder="./certs/example.com/fullchain.pem" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">私钥路径 (KeyFile，留空自动自签)</span>
                <input v-model="form.tlsKeyFile" type="text" placeholder="./certs/example.com/privkey.pem" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none" />
              </label>
            </div>
          </div>

          <div v-else-if="form.security === 'reality'" class="space-y-3 border-t border-line pt-3">
            <div class="flex items-center justify-between">
              <h4 class="font-semibold text-fg">REALITY 设置</h4>
              <button
                type="button"
                class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
                :disabled="generatingKeys"
                @click="generateRealityKeys"
              >
                {{ generatingKeys ? '生成中...' : '一键生成密钥对' }}
              </button>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label class="space-y-1">
                <span class="text-fg-muted">回落目标 (Dest)</span>
                <input v-model="form.realityDest" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">ServerNames (SNI，逗号分隔)</span>
                <input v-model="form.realityServerNames" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">PrivateKey（留空自动生成）</span>
                <input v-model="form.realityPrivateKey" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">PublicKey（留空自动生成）</span>
                <input v-model="form.realityPublicKey" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none" />
              </label>
              <label class="space-y-1">
                <span class="text-fg-muted">ShortIds（逗号分隔）</span>
                <div class="flex gap-1.5">
                  <input v-model="form.realityShortIds" type="text" placeholder="留空自动生成" class="flex-1 h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none" />
                  <button
                    type="button"
                    class="inline-flex h-8 px-2.5 items-center justify-center whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors shrink-0"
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
                  <input v-model="form.realitySpiderX" type="text" class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none" />
                </label>
              </div>
            </div>
          </div>

          <p v-else class="text-fg-muted">当前入站未开启 TLS / REALITY 加密安全层。</p>
        </div>

        <!-- TAB: sniffing -->
        <div v-else-if="activeModalTab === 'sniffing' && currentCap.canSniffing" class="space-y-3">
          <Switch v-model="form.sniffingEnabled" label="开启流量嗅探 (Sniffing)" />
          <p class="text-fg-muted leading-relaxed">
            开启后，Xray 将自动识别 <code class="px-1 py-0.5 rounded bg-hover">http</code>、<code class="px-1 py-0.5 rounded bg-hover">tls</code>、<code class="px-1 py-0.5 rounded bg-hover">quic</code> 与 <code class="px-1 py-0.5 rounded bg-hover">fakedns</code> 目标域名，供路由规则与链式分流匹配。
          </p>
        </div>

        <!-- TAB: advanced -->
        <div v-else-if="activeModalTab === 'advanced'" class="space-y-3">
          <div class="modal-section-card rounded-md p-3.5 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <span class="font-semibold text-fg">出口转发策略（一键跨机中转）</span>
              <span class="text-[11px] text-fg-muted">自动编排落地节点 + Outbound + Routing</span>
            </div>
            <Select v-model="form.relayTargetWorkerId" :options="relayTargetOptions" size="sm" />
            <p v-if="form.relayTargetWorkerId" class="text-[11px] text-sky-600 dark:text-sky-400">
              保存后将为目标主机自动检查/创建内部 VLESS+REALITY 落地入站，并把当前入站所有流量定向中转至该主机。
            </p>
            <p v-else class="text-[11px] text-fg-muted">
              选择其他在线主机即可一键组建双机链式落地中转；保留默认则按该主机的出站及路由规则处理流量。
            </p>
          </div>
        </div>
      </div>
    </template>
  </Modal>
</template>
