import type { NodeIR } from '@misub/core/types.js';
import {
  resolveNodeIRWireguardAddresses,
  extractWireguardCidrAddresses,
  isValidMihomoClientFingerprint,
  parseWireguardReserved,
} from '@misub/core/ir';
import type { SingboxDnsConfig } from '../../security/safe-dns.js';
import type { SingboxRuleSetDefinition } from '../../templates/builtin-rules-provider.js';
import { cleanControlChars } from '../name-utils.js';

const SINGBOX_TUN_INBOUND = Object.freeze({
  type: 'tun',
  tag: 'tun-in',
  address: ['172.19.0.1/30'],
  auto_route: true,
  strict_route: true,
  stack: 'mixed',
});

export interface SingboxTlsConfig {
  enabled?: boolean;
  server_name?: string;
  insecure?: boolean;
  alpn?: unknown[];
  utls?: { enabled: boolean; fingerprint: unknown };
  reality?: { enabled: boolean; public_key: unknown; short_id: unknown };
  ech?: { enabled: boolean; query_server_name?: unknown; config?: string[] };
}

export interface SingboxOutbound extends Record<string, unknown> {
  tag: string;
  type: string;
  name?: string;
  tls?: SingboxTlsConfig;
  transport?: Record<string, unknown>;
}

export interface SingboxEndpoint extends Record<string, unknown> {
  tag: string;
  type: string;
}

export interface BuildSingboxOutboundOptions {
  allowSnell?: boolean;
}

const TLS_CAPABLE_SINGBOX_TYPES = new Set(['vmess', 'vless', 'trojan', 'hysteria2', 'tuic', 'anytls', 'http']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function sanitizeSingboxTag(name: string | undefined | null): string {
  if (!name) return 'Untitled';
  const safe = cleanControlChars(name)
    .replace(/\s+/g, ' ')
    .replace(/[\r\n\t]/g, ' ')
    .trim();
  return safe || 'Untitled';
}

function parseSingboxPort(port: unknown): number | undefined {
  const num = Number.parseInt(String(port), 10);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : undefined;
}

function getHeaderHost(headers: Record<string, string | string[]> | undefined): string | undefined {
  if (!headers) return undefined;
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === 'host');
  if (!entry) return undefined;
  return Array.isArray(entry[1]) ? entry[1][0] : entry[1];
}

function applySingboxShadowsocksPluginFromIR(outbound: SingboxOutbound, pp: Record<string, unknown>): void {
  const plugin = typeof pp.plugin === 'string' ? pp.plugin : '';
  const opts = asRecord(pp.pluginOpts) || {};
  if (plugin === 'v2ray-plugin' || opts.mode === 'websocket') {
    outbound.plugin = 'v2ray-plugin';
    const pluginOptions = ['mode=websocket'];
    if (opts.host) pluginOptions.push(`host=${opts.host}`);
    if (opts.path) pluginOptions.push(`path=${opts.path}`);
    if (opts.tls || opts.mode === 'websocket-tls') pluginOptions.push('tls');
    outbound.plugin_opts = pluginOptions.join(';');
  }
}

function applySingboxTuicExtraFieldsFromIR(outbound: SingboxOutbound, pp: Record<string, unknown>): void {
  if (pp.congestionController) outbound.congestion_control = pp.congestionController;
  if (pp.udpOverStream !== undefined) outbound.udp_over_stream = Boolean(pp.udpOverStream);
  if (pp.zeroRttHandshake !== undefined) outbound.zero_rtt_handshake = Boolean(pp.zeroRttHandshake);
  const rawHeartbeat = pp.heartbeat ?? pp.heartbeatInterval;
  if (rawHeartbeat !== undefined) {
    const hb = String(rawHeartbeat).trim();
    if (hb) {
      outbound.heartbeat = /^\d+$/.test(hb) ? `${hb}ms` : hb;
    }
  }
  if (pp.network) outbound.network = pp.network;
}

/**
 * 将 WireGuard NodeIR 导出为 Sing-Box 1.11–1.14+ top-level endpoint 对象
 */
export function buildSingboxEndpointFromIR(ir: NodeIR | null | undefined): SingboxEndpoint | null {
  if (!ir || !ir.server || !ir.port) return null;
  if (String(ir.protocol || '').toLowerCase() !== 'wireguard') return null;

  const port = parseSingboxPort(ir.port);
  if (!port) return null;

  const tag = sanitizeSingboxTag(ir.name);
  const auth = ir.auth || {};
  const pp = (ir.protocolParams || {}) as Record<string, unknown>;

  const rawAddresses = extractWireguardCidrAddresses(resolveNodeIRWireguardAddresses(pp));
  const address = rawAddresses.length > 0 ? rawAddresses : ['10.0.0.2/32'];
  const allowedIps =
    Array.isArray(pp.allowedIps) && pp.allowedIps.length > 0
      ? pp.allowedIps.map(String).filter(Boolean)
      : ['0.0.0.0/0', '::/0'];

  const peer: Record<string, unknown> = {
    address: String(ir.server),
    port,
    public_key: auth.publicKey || '',
    allowed_ips: allowedIps,
  };
  if (auth.presharedKey) {
    peer.pre_shared_key = auth.presharedKey;
  }
  const parsedReserved = parseWireguardReserved(pp.reserved);
  if (
    parsedReserved &&
    parsedReserved.length === 3 &&
    parsedReserved.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
  ) {
    peer.reserved = parsedReserved;
  }

  const endpoint: SingboxEndpoint = {
    type: 'wireguard',
    tag,
    system: false,
    address,
    private_key: auth.privateKey || '',
    peers: [peer],
  };

  const mtu = Number(pp.mtu);
  if (Number.isInteger(mtu) && mtu >= 576 && mtu <= 65535) {
    endpoint.mtu = mtu;
  }

  return endpoint;
}

/**
 * 将标准 NodeIR 导出为 Sing-Box outbound 对象
 */
export function buildSingboxOutboundFromIR(
  ir: NodeIR | null | undefined,
  options: BuildSingboxOutboundOptions = {},
): SingboxOutbound | null {
  if (!ir || !ir.server || !ir.port) return null;

  const protocol = String(ir.protocol || '').toLowerCase();
  const tag = sanitizeSingboxTag(ir.name);
  const server = String(ir.server);
  const port = parseSingboxPort(ir.port);
  if (!port) return null;

  const auth = ir.auth || {};
  const transport = ir.transport || { type: 'tcp' as const };
  const tls = ir.tls || { enabled: false, security: 'none' as const };
  const pp = (ir.protocolParams || {}) as Record<string, unknown>;

  const outbound: SingboxOutbound = { tag, type: 'direct' };

  if (protocol === 'ss') {
    outbound.type = 'shadowsocks';
    outbound.server = server;
    outbound.server_port = port;
    outbound.method = auth.cipher || 'aes-128-gcm';
    outbound.password = auth.password || '';
    if (ir.udp) outbound.udp_over_tcp = false;
    applySingboxShadowsocksPluginFromIR(outbound, pp);
  } else if (protocol === 'vmess') {
    outbound.type = 'vmess';
    outbound.server = server;
    outbound.server_port = port;
    outbound.uuid = auth.uuid || '';
    outbound.security = auth.cipher || 'auto';
    outbound.alter_id = Number.isFinite(Number(auth.alterId)) ? Number(auth.alterId) : 0;
    if (tls.enabled || tls.sni) {
      outbound.tls = {
        enabled: true,
        server_name: String(tls.sni || server),
      };
      if (Array.isArray(tls.alpn) && tls.alpn.length > 0) outbound.tls.alpn = [...tls.alpn];
    }
    const net = transport.type;
    if (net === 'ws') {
      outbound.transport = { type: 'ws' };
      if (transport.path) outbound.transport.path = transport.path;
      const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
      if (host) outbound.transport.headers = { Host: host };
    } else if (net === 'grpc') {
      outbound.transport = {
        type: 'grpc',
        ...(transport.serviceName ? { service_name: transport.serviceName } : {}),
      };
    } else if (net === 'h2' || net === 'http') {
      outbound.transport = {
        type: 'http',
        ...(transport.host ? { host: Array.isArray(transport.host) ? transport.host : [transport.host] } : {}),
        ...(transport.path ? { path: transport.path } : {}),
      };
    } else if (net === 'httpupgrade') {
      outbound.transport = {
        type: 'httpupgrade',
        ...(transport.path ? { path: transport.path } : {}),
        ...(transport.host ? { host: transport.host } : {}),
      };
    }
  } else if (protocol === 'vless') {
    outbound.type = 'vless';
    outbound.server = server;
    outbound.server_port = port;
    outbound.uuid = auth.uuid || '';
    const vlessNet = String(transport.type || '').toLowerCase();
    if (vlessNet && vlessNet !== 'tcp' && vlessNet !== 'raw') {
      if (vlessNet === 'ws') {
        outbound.transport = { type: 'ws' };
        if (transport.path) outbound.transport.path = transport.path;
        const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
        if (host) outbound.transport.headers = { Host: host };
      } else if (vlessNet === 'grpc') {
        outbound.transport = { type: 'grpc' };
        if (transport.serviceName) outbound.transport.service_name = transport.serviceName;
      } else if (vlessNet === 'h2' || vlessNet === 'http') {
        outbound.transport = {
          type: 'http',
          ...(transport.host ? { host: Array.isArray(transport.host) ? transport.host : [transport.host] } : {}),
          ...(transport.path ? { path: transport.path } : {}),
        };
      } else if (vlessNet === 'httpupgrade') {
        outbound.transport = {
          type: 'httpupgrade',
          ...(transport.path ? { path: transport.path } : {}),
          ...(transport.host ? { host: transport.host } : {}),
        };
      } else if (vlessNet === 'xhttp') {
        // sing-box 暂不支持 xhttp transport，跳过该节点避免整份配置无法加载
        return null;
      }
    }
    if (auth.flow) outbound.flow = auth.flow;
    if (tls.reality) {
      const fp = isValidMihomoClientFingerprint(tls.clientFingerprint) ? tls.clientFingerprint : 'chrome';
      outbound.tls = {
        enabled: true,
        server_name: String(tls.sni || server),
        utls: {
          enabled: true,
          fingerprint: fp,
        },
        reality: {
          enabled: true,
          public_key: tls.reality.publicKey,
          short_id: tls.reality.shortId,
        },
      };
    } else if (tls.enabled || tls.sni) {
      outbound.tls = {
        enabled: true,
        server_name: String(tls.sni || server),
      };
      if (Array.isArray(tls.alpn) && tls.alpn.length > 0) outbound.tls.alpn = [...tls.alpn];
    }
  } else if (protocol === 'trojan') {
    outbound.type = 'trojan';
    outbound.server = server;
    outbound.server_port = port;
    outbound.password = auth.password || '';
    outbound.tls = {
      enabled: true,
      server_name: String(tls.sni || server),
    };
    if (transport.type === 'ws') {
      outbound.transport = {
        type: 'ws',
        path: transport.path || '/',
        headers: transport.headers || {},
      };
    } else if (transport.type === 'grpc') {
      outbound.transport = {
        type: 'grpc',
        ...(transport.serviceName ? { service_name: transport.serviceName } : {}),
      };
    }
  } else if (protocol === 'hysteria2') {
    outbound.type = 'hysteria2';
    outbound.server = server;
    outbound.server_port = port;
    outbound.password = auth.password || '';
    if (String(pp.obfs || '').toLowerCase() === 'salamander' && pp.obfsPassword) {
      outbound.obfs = {
        type: 'salamander',
        password: String(pp.obfsPassword),
      };
    }
    if (pp.ports) {
      const ranges = String(pp.ports)
        .split(',')
        .map((r) => r.trim().replace('-', ':'))
        .filter(Boolean);
      if (ranges.length > 0) outbound.server_ports = ranges;
    }
    const upVal = Number.parseInt(String(pp.up || ''), 10);
    if (Number.isFinite(upVal) && upVal > 0) outbound.up_mbps = upVal;
    const downVal = Number.parseInt(String(pp.down || ''), 10);
    if (Number.isFinite(downVal) && downVal > 0) outbound.down_mbps = downVal;
    outbound.tls = {
      enabled: true,
      server_name: String(tls.sni || server),
    };
  } else if (protocol === 'tuic') {
    outbound.type = 'tuic';
    outbound.server = server;
    outbound.server_port = port;
    outbound.uuid = auth.uuid || '';
    outbound.password = auth.password || '';
    applySingboxTuicExtraFieldsFromIR(outbound, pp);
    outbound.tls = {
      enabled: true,
      server_name: String(tls.sni || server),
    };
    if (Array.isArray(tls.alpn) && tls.alpn.length > 0) outbound.tls.alpn = [...tls.alpn];
  } else if (protocol === 'anytls') {
    outbound.type = 'anytls';
    outbound.server = server;
    outbound.server_port = port;
    outbound.password = auth.password || '';
    outbound.tls = {
      enabled: true,
      server_name: String(tls.sni || server),
    };
    if (Array.isArray(tls.alpn) && tls.alpn.length > 0) outbound.tls.alpn = [...tls.alpn];
  } else if (protocol === 'snell') {
    if (options.allowSnell === false) return null;
    const rawVer = pp.version !== undefined ? Number.parseInt(String(pp.version), 10) : 4;
    if (![4, 5, 6].includes(rawVer)) {
      return null;
    }
    outbound.type = 'snell';
    outbound.server = server;
    outbound.server_port = port;
    outbound.psk = auth.psk || auth.password || '';
    outbound.version = rawVer;
    const obfsOpts = asRecord(pp.obfsOpts);
    const obfsMode = String(obfsOpts?.mode || pp.obfs || '')
      .trim()
      .toLowerCase();
    if (obfsMode === 'http' && (rawVer === 4 || rawVer === 5)) {
      outbound.obfs_mode = 'http';
      const obfsHost = obfsOpts?.host ?? pp.obfsHost;
      if (typeof obfsHost === 'string' && obfsHost) outbound.obfs_host = obfsHost;
    }
  } else if (protocol === 'http' || protocol === 'https') {
    outbound.type = 'http';
    outbound.server = server;
    outbound.server_port = port;
    if (auth.username) outbound.username = auth.username;
    if (auth.password) outbound.password = auth.password;
    if (protocol === 'https' || tls.enabled || tls.sni) {
      outbound.tls = {
        enabled: true,
        server_name: String(tls.sni || server),
        insecure: tls.skipCertVerify === true,
      };
    }
  } else if (protocol === 'socks5') {
    if (pp.socksTls || tls.enabled) {
      // sing-box socks outbound 不支持 tls 字段，跳过 TLS SOCKS5 节点避免启动 decode 失败
      return null;
    }
    outbound.type = 'socks';
    outbound.server = server;
    outbound.server_port = port;
    if (auth.username) outbound.username = auth.username;
    if (auth.password) outbound.password = auth.password;
  } else {
    return null;
  }

  if (TLS_CAPABLE_SINGBOX_TYPES.has(outbound.type) && outbound.tls?.enabled) {
    if (tls.skipCertVerify === true) {
      outbound.tls.insecure = true;
    }
    if (tls.sni) {
      outbound.tls.server_name = String(tls.sni);
    }
    if (isValidMihomoClientFingerprint(tls.clientFingerprint)) {
      outbound.tls.utls = { enabled: true, fingerprint: tls.clientFingerprint };
    }
    if (tls.ech?.enabled) {
      const ech: NonNullable<SingboxTlsConfig['ech']> = { enabled: true };
      if (tls.ech.queryServerName) {
        ech.query_server_name = tls.ech.queryServerName;
      } else if (tls.ech.config) {
        ech.config = [`-----BEGIN ECH CONFIGS-----\n${tls.ech.config}\n-----END ECH CONFIGS-----`];
      }
      outbound.tls.ech = ech;
    }
  }

  if (ir.tfo) {
    outbound.tcp_fast_open = true;
  }

  return outbound;
}

function isIpServerTag(server: unknown): boolean {
  const clean = String(server || '').trim();
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(clean) || clean.includes(':');
}

/**
 * 构建 Sing-Box 顶层配置对象
 */
export function buildSingboxConfigEnvelope({
  dnsConfig,
  proxyOutbounds,
  endpoints = [],
  groupOutbounds,
  finalOutbound,
  ruleSets,
  routeRules,
  clashApi = null,
  useHttpClients = false,
}: {
  dnsConfig: SingboxDnsConfig;
  proxyOutbounds: Array<Record<string, unknown>>;
  endpoints?: Array<Record<string, unknown>>;
  groupOutbounds: Array<Record<string, unknown>>;
  finalOutbound: string;
  ruleSets: Array<SingboxRuleSetDefinition | Record<string, unknown>>;
  routeRules: Array<Record<string, unknown>>;
  clashApi?: Record<string, unknown> | null;
  useHttpClients?: boolean;
}): {
  log: { level: string };
  dns: SingboxDnsConfig;
  endpoints?: Array<Record<string, unknown>>;
  http_clients?: Array<Record<string, unknown>>;
  inbounds: Array<Record<string, unknown>>;
  outbounds: Array<Record<string, unknown>>;
  route: {
    auto_detect_interface: boolean;
    default_domain_resolver: string;
    default_http_client?: string;
    final: string;
    rule_set: Array<SingboxRuleSetDefinition | Record<string, unknown>>;
    rules: Array<Record<string, unknown>>;
  };
  experimental: { cache_file: { enabled: boolean }; clash_api?: Record<string, unknown> };
} {
  // Sing-Box 1.13+ 已彻底移除 block outbound，selector 亦不允许引用 REJECT；
  // 统一将 REJECT / REJECT-DROP 及以之为默认出口的选择组收敛为路由 action: 'reject'。
  const detourReferencedTags = new Set<string>();
  for (const srv of dnsConfig.servers || []) {
    if (typeof srv.detour === 'string' && srv.detour) detourReferencedTags.add(srv.detour);
  }
  for (const rs of ruleSets || []) {
    if (rs && typeof rs.download_detour === 'string' && rs.download_detour) {
      detourReferencedTags.add(rs.download_detour);
    }
  }
  for (const proxy of proxyOutbounds || []) {
    if (typeof proxy.detour === 'string' && proxy.detour) detourReferencedTags.add(proxy.detour);
  }
  for (const ep of endpoints || []) {
    if (typeof ep.detour === 'string' && ep.detour) detourReferencedTags.add(ep.detour);
  }

  const rejectDefaultGroups = new Map<string, 'default' | 'drop'>();
  for (const group of groupOutbounds) {
    const tag = typeof group.tag === 'string' ? group.tag : '';
    if (!tag || group.type !== 'selector' || detourReferencedTags.has(tag)) continue;
    const members = Array.isArray(group.outbounds) ? group.outbounds.map(String) : [];
    const primary = String(group.default || members[0] || '').toUpperCase();
    if (primary === 'REJECT') {
      rejectDefaultGroups.set(tag, 'default');
    } else if (primary === 'REJECT-DROP') {
      rejectDefaultGroups.set(tag, 'drop');
    }
  }

  const sanitizedRouteRules = routeRules.map((rule) => {
    const outboundTag = typeof rule.outbound === 'string' ? rule.outbound : '';
    const upperOutbound = outboundTag.toUpperCase();
    let rejectMethod: 'default' | 'drop' | null = null;
    if (upperOutbound === 'REJECT') {
      rejectMethod = 'default';
    } else if (upperOutbound === 'REJECT-DROP') {
      rejectMethod = 'drop';
    } else if (outboundTag && rejectDefaultGroups.has(outboundTag)) {
      rejectMethod = rejectDefaultGroups.get(outboundTag)!;
    }
    if (!rejectMethod) {
      return rule;
    }
    const { outbound: _omitted, ...rest } = rule;
    return rejectMethod === 'drop' ? { ...rest, action: 'reject', method: 'drop' } : { ...rest, action: 'reject' };
  });

  const workingGroups: Array<Record<string, unknown> & { outbounds: string[] }> = groupOutbounds
    .filter((group) => !rejectDefaultGroups.has(String(group.tag || '')))
    .map((group) => {
      const rawMembers = Array.isArray(group.outbounds) ? group.outbounds.map(String) : [];
      const filteredMembers = rawMembers.filter((member) => {
        const upper = member.toUpperCase();
        if (upper === 'REJECT' || upper === 'REJECT-DROP') return false;
        return !rejectDefaultGroups.has(member);
      });
      return {
        ...group,
        outbounds: filteredMembers,
      };
    });

  const droppedUrltestTags = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const group of workingGroups) {
      const tag = String(group.tag || '');
      if (droppedUrltestTags.has(tag)) continue;
      group.outbounds = group.outbounds.filter((member) => !droppedUrltestTags.has(member));
      if (group.type === 'urltest' && group.outbounds.length === 0) {
        droppedUrltestTags.add(tag);
        changed = true;
      }
    }
  }

  const sanitizedGroupOutbounds = workingGroups
    .filter((group) => !droppedUrltestTags.has(String(group.tag || '')))
    .map((group) => {
      const finalMembers =
        group.type === 'selector' && group.outbounds.length === 0 ? ['DIRECT'] : group.outbounds;
      const next: Record<string, unknown> = {
        ...group,
        outbounds: finalMembers,
      };
      if (next.type === 'selector') {
        const currentDefault = typeof next.default === 'string' ? next.default : '';
        if (!currentDefault || !finalMembers.includes(currentDefault)) {
          next.default = finalMembers[0];
        }
      } else {
        delete next.default;
      }
      return next;
    });

  const filteredProxyOutbounds = (proxyOutbounds || []).filter(
    (item) => !(String(item?.tag || '') === 'DIRECT' && String(item?.type || '') === 'direct'),
  );

  const finalOutbounds: Array<Record<string, unknown>> = [
    { tag: 'DIRECT', type: 'direct' },
    ...filteredProxyOutbounds,
    ...sanitizedGroupOutbounds,
  ];
  const finalEndpoints = Array.isArray(endpoints) ? [...endpoints] : [];
  const finalOutboundTags = new Set([
    ...finalOutbounds.map((o) => String(o.tag || '')).filter(Boolean),
    ...finalEndpoints.map((ep) => String(ep.tag || '')).filter(Boolean),
  ]);
  const resolvedFinalOutbound = finalOutboundTags.has(finalOutbound)
    ? finalOutbound
    : String(sanitizedGroupOutbounds.find((g) => g.tag !== '🌐 DNS 出口')?.tag || 'DIRECT');

  const sanitizedDnsServers = (dnsConfig.servers || []).map((srv) => {
    const detour = typeof srv.detour === 'string' ? srv.detour.trim() : '';
    if (!detour || detour.toUpperCase() === 'DIRECT' || !finalOutboundTags.has(detour)) {
      const { detour: _dropped, ...rest } = srv;
      return rest;
    }
    return { ...srv, detour };
  });
  const sanitizedDnsConfig: SingboxDnsConfig = {
    ...dnsConfig,
    servers: sanitizedDnsServers,
  };

  const rawRuleSets = Array.isArray(ruleSets) ? ruleSets : [];
  let preferredRuleSetDetour = '';
  for (const rs of rawRuleSets) {
    const detour = rs && typeof rs.download_detour === 'string' ? rs.download_detour.trim() : '';
    if (detour && detour.toUpperCase() !== 'DIRECT' && finalOutboundTags.has(detour)) {
      preferredRuleSetDetour = detour;
      break;
    }
  }

  let sanitizedRuleSets: Array<SingboxRuleSetDefinition | Record<string, unknown>>;
  let httpClients: Array<Record<string, unknown>> | undefined;
  let defaultHttpClient: string | undefined;

  if (useHttpClients) {
    sanitizedRuleSets = rawRuleSets.map((rs) => {
      if (!rs || typeof rs !== 'object') return rs;
      const { download_detour: _legacyDetour, ...rest } = rs as Record<string, unknown>;
      return rest;
    });
    if (sanitizedRuleSets.length > 0) {
      httpClients = [
        {
          tag: 'rule-set-http',
          ...(preferredRuleSetDetour ? { detour: preferredRuleSetDetour } : {}),
        },
      ];
      defaultHttpClient = 'rule-set-http';
    }
  } else {
    sanitizedRuleSets = rawRuleSets.map((rs) => {
      if (!rs || typeof rs !== 'object') return rs;
      const record = rs as Record<string, unknown>;
      const isRemote = String(record.type || '').toLowerCase() === 'remote';
      if (!isRemote) {
        const { download_detour: _dropped, ...rest } = record;
        return rest;
      }
      const detour = typeof record.download_detour === 'string' ? record.download_detour.trim() : '';
      if (!detour || detour.toUpperCase() === 'DIRECT' || !finalOutboundTags.has(detour)) {
        return { ...record, download_detour: 'DIRECT' };
      }
      return { ...record, download_detour: detour };
    });
  }

  const ipBootstrapServer = sanitizedDnsConfig.servers.find((srv) => !srv.detour && isIpServerTag(srv.server));
  const defaultDomainResolver = ipBootstrapServer?.tag || sanitizedDnsConfig.servers[0]?.tag || 'dns-cn-1';

  const experimental: { cache_file: { enabled: boolean }; clash_api?: Record<string, unknown> } = {
    cache_file: { enabled: true },
    ...(clashApi ? { clash_api: clashApi } : {}),
  };

  return {
    log: { level: 'info' },
    dns: sanitizedDnsConfig,
    ...(finalEndpoints.length > 0 ? { endpoints: finalEndpoints } : {}),
    ...(httpClients ? { http_clients: httpClients } : {}),
    inbounds: [{ ...SINGBOX_TUN_INBOUND, address: [...SINGBOX_TUN_INBOUND.address] }],
    outbounds: finalOutbounds,
    route: {
      auto_detect_interface: true,
      default_domain_resolver: defaultDomainResolver,
      ...(defaultHttpClient ? { default_http_client: defaultHttpClient } : {}),
      final: resolvedFinalOutbound,
      rule_set: sanitizedRuleSets,
      rules: sanitizedRouteRules,
    },
    experimental,
  };
}
