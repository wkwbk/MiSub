import type { ClashProxy, NodeIR } from '@misub/core/types.js';
import {
  resolveNodeIRWireguardAddresses,
  ensureNodeIR,
  extractWireguardCidrAddresses,
  isValidMihomoClientFingerprint,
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
  return Number.isFinite(num) ? num : undefined;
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
  if (pp.heartbeat !== undefined) outbound.heartbeat = String(pp.heartbeat);
  if (pp.network) outbound.network = pp.network;
}

/**
 * 将标准 NodeIR 导出为 Sing-Box outbound 对象
 */
export function buildSingboxOutboundFromIR(ir: NodeIR | null | undefined): SingboxOutbound | null {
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
    if (tls.enabled || tls.sni || tls.skipCertVerify) {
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
    } else if (tls.enabled || tls.sni || tls.skipCertVerify) {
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
    outbound.type = 'snell';
    outbound.server = server;
    outbound.server_port = port;
    outbound.psk = auth.psk || auth.password || '';
    if (pp.version) outbound.version = Number(pp.version);
  } else if (protocol === 'wireguard') {
    outbound.type = 'wireguard';
    outbound.server = server;
    outbound.server_port = port;
    outbound.private_key = auth.privateKey || '';
    outbound.local_address = extractWireguardCidrAddresses(
      resolveNodeIRWireguardAddresses(pp),
    );
    outbound.peer_public_key = auth.publicKey || '';
    outbound.pre_shared_key = auth.presharedKey || '';
    if (pp.reserved !== undefined) outbound.reserved = pp.reserved;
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
    outbound.type = 'socks';
    outbound.server = server;
    outbound.server_port = port;
    if (auth.username) outbound.username = auth.username;
    if (auth.password) outbound.password = auth.password;
    if (pp.socksTls || tls.enabled) {
      outbound.tls = {
        enabled: true,
        server_name: String(tls.sni || server),
      };
    }
  } else {
    return null;
  }

  if (tls.skipCertVerify === true) {
    outbound.tls = outbound.tls || {};
    outbound.tls.enabled = true;
    outbound.tls.insecure = true;
  }
  if (tls.sni && (protocol !== 'ss' || tls.enabled || outbound.tls?.enabled)) {
    outbound.tls = outbound.tls || {};
    outbound.tls.server_name = String(tls.sni);
  }
  if (isValidMihomoClientFingerprint(tls.clientFingerprint)) {
    outbound.tls = outbound.tls || {};
    outbound.tls.utls = { enabled: true, fingerprint: tls.clientFingerprint };
  }
  if (tls.ech?.enabled && outbound.tls?.enabled) {
    const ech: NonNullable<SingboxTlsConfig['ech']> = { enabled: true };
    if (tls.ech.queryServerName) {
      ech.query_server_name = tls.ech.queryServerName;
    } else if (tls.ech.config) {
      ech.config = [`-----BEGIN ECH CONFIGS-----\n${tls.ech.config}\n-----END ECH CONFIGS-----`];
    }
    outbound.tls.ech = ech;
  }

  if (ir.tfo) {
    outbound.tcp_fast_open = true;
  }

  return outbound;
}

/**
 * 兼容入口：接受 NodeIR 或 ClashProxy，统一转换为 Sing-Box outbound 对象
 */
export function buildSingboxOutbound(
  proxy: NodeIR | ClashProxy | Record<string, unknown>,
): SingboxOutbound | null {
  const ir = ensureNodeIR(proxy);
  return ir ? buildSingboxOutboundFromIR(ir) : null;
}

/**
 * 构建 Sing-Box 顶层配置对象
 */
export function buildSingboxConfigEnvelope({
  dnsConfig,
  proxyOutbounds,
  groupOutbounds,
  finalOutbound,
  ruleSets,
  routeRules,
  clashApi = null,
}: {
  dnsConfig: SingboxDnsConfig;
  proxyOutbounds: Array<Record<string, unknown>>;
  groupOutbounds: Array<Record<string, unknown>>;
  finalOutbound: string;
  ruleSets: Array<SingboxRuleSetDefinition | Record<string, unknown>>;
  routeRules: Array<Record<string, unknown>>;
  clashApi?: Record<string, unknown> | null;
}): {
  log: { level: string };
  dns: SingboxDnsConfig;
  inbounds: Array<Record<string, unknown>>;
  outbounds: Array<Record<string, unknown>>;
  route: {
    auto_detect_interface: boolean;
    default_domain_resolver: string;
    final: string;
    rule_set: Array<SingboxRuleSetDefinition | Record<string, unknown>>;
    rules: Array<Record<string, unknown>>;
  };
  experimental?: { clash_api: Record<string, unknown> };
} {
  return {
    log: { level: 'info' },
    dns: dnsConfig,
    inbounds: [{ ...SINGBOX_TUN_INBOUND, address: [...SINGBOX_TUN_INBOUND.address] }],
    outbounds: [
      { tag: 'DIRECT', type: 'direct' },
      { tag: 'REJECT', type: 'block' },
      ...proxyOutbounds,
      ...groupOutbounds,
    ],
    route: {
      auto_detect_interface: true,
      default_domain_resolver: dnsConfig.servers[0]?.tag || 'dns-cn-1',
      final: finalOutbound,
      rule_set: ruleSets,
      rules: routeRules,
    },
    ...(clashApi ? { experimental: { clash_api: clashApi } } : {}),
  };
}
