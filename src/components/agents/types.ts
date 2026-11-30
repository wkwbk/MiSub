export interface AgentConfig {
  enabled: boolean;
  endpoint: string;
  hasToken: boolean;
}

export interface HealthInfo {
  success: boolean;
  version?: string;
  uptimeSeconds?: number;
  workersTotal?: number;
  workersOnline?: number;
  inboundsTotal?: number;
  usersTotal?: number;
  globalOutboundsTotal?: number;
  routingProfilesTotal?: number;
  probeCore?: string;
  probeCorePath?: string;
  error?: string;
}

export interface WorkerMetrics {
  cpuPercent: number;
  memUsedBytes: number;
  memTotalBytes: number;
  swapUsedBytes?: number;
  swapTotalBytes?: number;
  diskUsedBytes?: number;
  diskTotalBytes?: number;
  tcpConnections?: number;
  udpConnections?: number;
  uptimeSec: number;
  rxBytesPerSec: number;
  txBytesPerSec: number;
}

export interface WorkerCommandResult {
  id: string;
  action: string;
  ok: boolean;
  message?: string;
  finishedAt: string;
}

export interface CertInfo {
  domain: string;
  certFile: string;
  keyFile: string;
  issuer?: string;
  notAfter?: string;
  daysLeft: number;
  updatedAt?: string;
}

export interface NetDiagItem {
  name: string;
  carrier: string;
  target: string;
  avgMs: number;
  lossPct: number;
  route?: string;
  hops?: string[];
  error?: string;
}

export interface NetDiagReport {
  testedAt: string;
  results: NetDiagItem[];
}

export interface NetDiagHistoryPoint {
  testedAt: string;
  latencies: Record<string, number>;
}

export interface TrafficBucket {
  hour: string;
  up: number;
  down: number;
}

export interface NotifyEvents {
  workerOffline: boolean;
  coreError: boolean;
  certExpiring: boolean;
  quotaWarning: boolean;
  maxIpAlert: boolean;
}

export interface NotifyConfig {
  enabled: boolean;
  hasTelegramToken?: boolean;
  telegramChatId: string;
  webhookUrl: string;
  hasWebhookSecret?: boolean;
  events: NotifyEvents;
}

export interface WorkerInfo {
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
  singboxInstalled?: boolean;
  singboxRunning?: boolean;
  singboxVersion?: string;
  dryRun: boolean;
  configVersion: number;
  appliedVersion: number;
  inboundsCount: number;
  online: boolean;
  onlineUsersCount?: number;
  lastSeen: string;
  lastError?: string;
  metrics?: WorkerMetrics;
  lastCommandResult?: WorkerCommandResult;
  certs?: CertInfo[];
  netDiag?: NetDiagReport;
}

export interface ClientSpec {
  id?: string;
  email: string;
  uuid?: string;
  password?: string;
  flow?: string;
  enable: boolean;
  expiryTime: number;
  totalGB: number;
  resetDay?: number;
  lastResetAt?: number;
  maxOnlineIps?: number;
  online?: boolean;
  up?: number;
  down?: number;
  subSync: boolean;
  shareLink?: string;
}

export interface StreamSettings {
  network: 'tcp' | 'ws' | 'grpc' | 'xhttp' | 'httpupgrade' | 'udp';
  security: 'none' | 'tls' | 'reality';
  wsSettings?: { path: string; host: string };
  grpcSettings?: { serviceName: string; multiMode: boolean };
  xhttpSettings?: { path: string; host: string; mode: 'auto' | 'packet-up' | 'stream-up' | 'stream-one' };
  httpupgradeSettings?: { path: string; host: string };
  tlsSettings?: { serverName: string; alpn: string[]; certFile: string; keyFile: string; allowInsecure?: boolean };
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

export interface Hysteria2Settings {
  upMbps?: number;
  downMbps?: number;
  obfsType?: '' | 'salamander';
  obfsPassword?: string;
  ignoreClientBandwidth?: boolean;
  portHopping?: string;
}

export interface TuicSettings {
  congestionControl?: 'bbr' | 'cubic' | 'new_reno';
  zeroRttHandshake?: boolean;
}

export type ProtocolName = 'vless' | 'vmess' | 'trojan' | 'shadowsocks' | 'hysteria2' | 'tuic' | 'anytls';
export type InboundModalTab = 'basic' | 'protocol' | 'transport' | 'security' | 'sniffing' | 'advanced';

export interface UserInboundLink {
  inboundId: string;
  workerId: string;
  workerName: string;
  remark: string;
  protocol: ProtocolName | string;
  port: number;
  enabled: boolean;
  shareLink?: string;
}

export type UserInboundScope = 'manual' | 'all' | 'workers' | 'protocols';

export interface UserSpec {
  id: string;
  email: string;
  note?: string;
  uuid?: string;
  password?: string;
  flow?: string;
  enable: boolean;
  expiryTime: number;
  totalGB: number;
  resetDay?: number;
  lastResetAt?: number;
  quotaDisabled?: boolean;
  maxOnlineIps?: number;
  online?: boolean;
  onlineWorkers?: string[];
  up?: number;
  down?: number;
  subSync: boolean;
  inboundScope?: UserInboundScope;
  allowedWorkerIds?: string[];
  allowedProtocols?: string[];
  inboundIds: string[];
  links?: UserInboundLink[];
  createdAt: string;
  updatedAt?: string;
}

export interface GlobalOutboundSpec {
  id: string;
  tag: string;
  remark?: string;
  protocol: string;
  domainStrategy?: string;
  sourceUri?: string;
  settings?: Record<string, unknown>;
  streamSettings?: StreamSettings;
  enabled: boolean;
  applyAllWorkers: boolean;
  workerIds?: string[];
  createdAt: string;
  updatedAt?: string;
}

export interface RoutingProfileSpec {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  priority: number;
  applyAllWorkers: boolean;
  workerIds?: string[];
  rules: RoutingRuleSpec[];
  createdAt: string;
  updatedAt?: string;
}

export interface ProtocolCapability {
  canTransport: boolean;
  canSecurity: boolean;
  allowedSecurities: Array<'none' | 'tls' | 'reality'>;
  canSniffing: boolean;
  usesUUID: boolean;
  usesPassword: boolean;
  supportsFlow: boolean;
  supportsSelfSignedTls: boolean;
  defaultPort: number;
  defaultSecurity: 'none' | 'tls' | 'reality';
}

export interface InboundSpec {
  id: string;
  workerId: string;
  tag: string;
  remark: string;
  protocol: ProtocolName;
  listen: string;
  port: number;
  shareHost?: string;
  sharePort?: number;
  enabled: boolean;
  sniMux?: boolean;
  method?: string;
  password?: string;
  totalGB?: number;
  expiryTime?: number;
  streamSettings: StreamSettings;
  sniffing: { enabled: boolean; destOverride: string[] };
  hysteria2Settings?: Hysteria2Settings;
  tuicSettings?: TuicSettings;
  clients: ClientSpec[];
  up?: number;
  down?: number;
  onlineCount?: number;
  shareLink?: string;
  relayTargetWorkerId?: string;
  relayLandingInboundId?: string;
  createdAt: string;
}

export interface OutboundSpec {
  id: string;
  tag: string;
  remark?: string;
  protocol: string;
  isDefault?: boolean;
  domainStrategy?: string;
  sourceUri?: string;
  settings?: Record<string, unknown>;
  createdAt?: string;
}

export interface RoutingRuleSpec {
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

export interface ProbeResult {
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

export interface EditableClient {
  id?: string;
  email: string;
  uuid: string;
  password: string;
  flow: string;
  enable: boolean;
  expiryLocal: string;
  totalGBInput: number;
  resetDay: number;
  maxOnlineIps: number;
  subSync: boolean;
  shareLink?: string;
}

export type WorkerCommandAction =
  | 'restart_xray'
  | 'upgrade_xray'
  | 'restart_singbox'
  | 'upgrade_singbox'
  | 'upgrade_worker'
  | 'update_geodata'
  | 'run_netdiag';

export interface PendingImportSummary {
  filename: string;
  workersCount: number;
  inboundsCount: number;
  exportedAt?: string;
}

export interface ConfigPreviewData {
  workerName: string;
  configVersion: number;
  xrayConfig: string;
  singboxConfig: string;
}

export interface WorkerLogsMeta {
  xrayRunning?: boolean;
  xrayVersion?: string;
  singboxRunning?: boolean;
  singboxVersion?: string;
  lastError?: string;
  lastCommandResult?: WorkerCommandResult;
}

export interface CloudflareZone {
  id: string;
  name: string;
  status: string;
}

export interface CloudflareDnsRecord {
  id?: string;
  type: 'A' | 'AAAA' | 'CNAME' | 'TXT' | string;
  name: string;
  content: string;
  ttl: number;
  proxied?: boolean;
}

export interface ManagedCertInfo {
  domain: string;
  email?: string;
  issuer?: string;
  notAfter?: string;
  daysLeft: number;
  updatedAt?: string;
  method?: string;
  targetWorkerIds?: string[];
}
