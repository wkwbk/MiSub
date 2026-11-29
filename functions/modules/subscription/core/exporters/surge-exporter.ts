import type { ClashProxy, NodeIR } from '@misub/core/types.js';
import {
  resolveNodeIRWireguardAddresses,
  ensureNodeIR,
  extractWireguardBareIpPair,
} from '@misub/core/ir';
import { quoteIniValue, sanitizeIniNodeName } from '../name-utils-ini.js';

export interface SurgeProxyExportResult {
  proxyLine: string;
  wireguardSection?: string;
}

export interface IniWireGuardSectionOptions {
  name?: string;
  sectionName?: string;
  defaultDns?: string | null;
  defaultAllowedIps?: string | null;
  quoteSingleAllowedIp?: boolean;
  includeClientId?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function surgeQuote(value: unknown): string {
  return quoteIniValue(value, { emptyForFalsy: true });
}

function getHeaderHost(headers: Record<string, string | string[]> | undefined): string | undefined {
  if (!headers) return undefined;
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === 'host');
  if (!entry) return undefined;
  return Array.isArray(entry[1]) ? entry[1][0] : entry[1];
}

/**
 * 从标准 NodeIR 构建 Surge / Shadowrocket INI `[WireGuard ...]` 区块
 */
export function buildIniWireGuardSectionFromIR(
  ir: NodeIR,
  {
    name,
    sectionName,
    defaultDns = null,
    defaultAllowedIps = null,
    quoteSingleAllowedIp = true,
    includeClientId = true,
  }: IniWireGuardSectionOptions = {},
): string {
  const auth = ir.auth || {};
  const pp = (ir.protocolParams || {}) as Record<string, unknown>;
  const wgLines = [
    `[WireGuard ${sectionName || `WG_${String(name || ir.name || 'WireGuard').replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]/g, '_')}`}]`,
  ];

  if (auth.privateKey) {
    wgLines.push(`private-key = ${auth.privateKey}`);
  }

  const addresses = resolveNodeIRWireguardAddresses(pp);
  const { ipv4, ipv6 } = extractWireguardBareIpPair(addresses);
  if (ipv4) wgLines.push(`self-ip = ${ipv4}`);
  if (ipv6) wgLines.push(`self-ip-v6 = ${ipv6}`);

  if (pp.dns) {
    const dnsServers = Array.isArray(pp.dns) ? pp.dns.join(', ') : String(pp.dns);
    if (dnsServers) wgLines.push(`dns-server = ${dnsServers}`);
  } else if (defaultDns) {
    wgLines.push(`dns-server = ${defaultDns}`);
  }

  if (pp.mtu !== undefined) {
    wgLines.push(`mtu = ${pp.mtu}`);
  }

  const peerParts: string[] = [];
  if (auth.publicKey) {
    peerParts.push(`public-key = ${auth.publicKey}`);
  }

  const allowedIps = pp.allowedIps
    ? Array.isArray(pp.allowedIps)
      ? pp.allowedIps.join(', ')
      : String(pp.allowedIps)
    : (defaultAllowedIps ?? (ipv6 === undefined ? '0.0.0.0/0' : '0.0.0.0/0, ::/0'));

  peerParts.push(
    quoteSingleAllowedIp || allowedIps.includes(',') ? `allowed-ips = "${allowedIps}"` : `allowed-ips = ${allowedIps}`,
  );

  const server = String(ir.server);
  const endpointHost = server.includes(':') && !server.startsWith('[') ? `[${server}]` : server;
  peerParts.push(`endpoint = ${endpointHost}:${ir.port}`);

  if (auth.presharedKey) {
    peerParts.push(`preshared-key = ${auth.presharedKey}`);
  }
  if (pp.persistentKeepalive !== undefined) {
    peerParts.push(`keepalive = ${pp.persistentKeepalive}`);
  }
  if (includeClientId && pp.reserved !== undefined) {
    const reserved = Array.isArray(pp.reserved) ? pp.reserved.join('/') : String(pp.reserved);
    peerParts.push(`client-id = ${reserved}`);
  }

  if (peerParts.length > 0) {
    wgLines.push(`peer = (${peerParts.join(', ')})`);
  }

  return wgLines.join('\n');
}

/**
 * 兼容入口：接受 NodeIR 或 ClashProxy 构建 `[WireGuard ...]` 区块
 */
export function buildIniWireGuardSection(
  proxy: NodeIR | ClashProxy | Record<string, unknown>,
  options: IniWireGuardSectionOptions = {},
): string {
  const ir = ensureNodeIR(proxy);
  if (!ir) {
    return `[WireGuard ${options.sectionName || 'WG_WireGuard'}]`;
  }
  return buildIniWireGuardSectionFromIR(ir, options);
}

function appendSurgeTlsParams(parts: string[], ir: NodeIR): void {
  const tls = ir.tls;
  if (!tls) return;
  if (tls.sni !== undefined && tls.sni !== '') {
    parts.push(`sni=${tls.sni}`);
  }
  if (tls.skipCertVerify === true) {
    parts.push('skip-cert-verify=true');
  }
  if (tls.serverCertFingerprintSha256) {
    parts.push(`server-cert-fingerprint-sha256=${tls.serverCertFingerprintSha256}`);
  }
}

export function getSurgeWireGuardSectionName(name: string, allowHyphen = false): string {
  const pattern = allowHyphen ? /[^a-zA-Z0-9_\u4e00-\u9fa5-]/g : /[^a-zA-Z0-9_\u4e00-\u9fa5]/g;
  return `WG_${String(name || 'WireGuard').replace(pattern, '_')}`;
}

/**
 * 将标准 NodeIR 导出为 Surge `[Proxy]` 行及可选 `[WireGuard ...]` 区块
 */
export function buildSurgeProxyFromIR(
  ir: NodeIR | null | undefined,
  { mode = 'builtin' }: { mode?: 'builtin' | 'template' } = {},
): SurgeProxyExportResult | null {
  if (!ir || !ir.server || !ir.port) return null;

  const protocol = String(ir.protocol || '').toLowerCase();

  const isBuiltin = mode === 'builtin';
  const name = isBuiltin ? sanitizeIniNodeName(ir.name) : ir.name || 'Untitled';
  const server = ir.server;
  const port = ir.port;
  const auth = ir.auth || {};
  const transport = ir.transport || { type: 'tcp' as const };
  const tls = ir.tls || { enabled: false, security: 'none' as const };
  const pp = (ir.protocolParams || {}) as Record<string, unknown>;
  const q = isBuiltin ? surgeQuote : (v: unknown) => String(v ?? '');

  if (protocol === 'wireguard') {
    const addresses = resolveNodeIRWireguardAddresses(pp);
    const { ipv4, ipv6 } = extractWireguardBareIpPair(addresses);
    if (!isBuiltin && (!auth.privateKey || !auth.publicKey || (!ipv4 && !ipv6))) {
      return null;
    }

    const sectionName = getSurgeWireGuardSectionName(name, !isBuiltin);
    return {
      proxyLine: isBuiltin
        ? `${name} = wireguard, section-name = ${sectionName}`
        : `${name} = wireguard, section-name=${sectionName}`,
      wireguardSection: buildIniWireGuardSectionFromIR(ir, {
        name,
        sectionName,
        defaultDns: isBuiltin ? '8.8.8.8, 1.1.1.1' : null,
        defaultAllowedIps: isBuiltin ? null : ipv6 ? '0.0.0.0/0, ::/0' : '0.0.0.0/0',
        quoteSingleAllowedIp: isBuiltin,
        includeClientId: true,
      }),
    };
  }

  const parts: string[] = [];

  if (protocol === 'ss') {
    parts.push(`${name} = ss`, server, String(port));
    parts.push(`encrypt-method=${auth.cipher || 'aes-128-gcm'}`);
    parts.push(`password=${q(auth.password || '')}`);
    const plugin = typeof pp.plugin === 'string' ? pp.plugin : '';
    const opts = asRecord(pp.pluginOpts) || {};
    if (plugin === 'obfs-local' || opts.mode === 'http' || opts.mode === 'tls' || pp.obfs) {
      const obfsMode = opts.mode || pp.obfs;
      if (obfsMode) parts.push(`obfs=${obfsMode}`);
      const obfsHost = opts.host || pp.obfsHost;
      if (obfsHost) parts.push(`obfs-host=${obfsHost}`);
      const obfsUri = opts.uri || pp.obfsUri;
      if (obfsUri) parts.push(`obfs-uri=${obfsUri}`);
    } else if (plugin === 'v2ray-plugin' || opts.mode === 'websocket') {
      if (!isBuiltin || opts.mode === 'websocket' || opts.mode === 'websocket-tls') {
        parts.push('ws=true');
        if (opts.path) parts.push(`ws-path=${isBuiltin ? q(opts.path) : opts.path}`);
        if (opts.host) parts.push(`ws-headers=Host:${opts.host}`);
        if (opts.tls || opts.mode === 'websocket-tls') parts.push('tls=true');
      }
    }
    if (isBuiltin && pp.udpPort) parts.push(`udp-port=${pp.udpPort}`);
    if (ir.udp) parts.push('udp-relay=true');
  } else if (protocol === 'vmess') {
    parts.push(`${name} = vmess`, server, String(port), `username=${auth.uuid || ''}`);
    if (isBuiltin && auth.cipher && auth.cipher !== 'auto') {
      parts.push(`encrypt-method=${auth.cipher}`);
    }
    if (isBuiltin && tls.enabled) parts.push('tls=true');
    if (transport.type === 'ws') {
      parts.push('ws=true');
      if (transport.path) parts.push(`ws-path=${transport.path}`);
      const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
      if (host) parts.push(`ws-headers=Host:${host}`);
    } else if (!isBuiltin && transport.type === 'grpc') {
      parts.push('transport=grpc');
      if (transport.serviceName) parts.push(`grpc-service-name=${transport.serviceName}`);
    } else if (!isBuiltin && transport.type === 'h2') {
      parts.push('transport=h2');
      if (transport.path) parts.push(`h2-path=${transport.path}`);
      if (transport.host) {
        const host = Array.isArray(transport.host) ? transport.host[0] : transport.host;
        if (host) parts.push(`h2-host=${host}`);
      }
    }
    if (auth.alterId === 0 || auth.alterId === undefined) {
      parts.push('vmess-aead=true');
    }
    if (!isBuiltin && (tls.enabled || tls.sni !== undefined)) {
      parts.push('tls=true');
    }
    appendSurgeTlsParams(parts, ir);
  } else if (protocol === 'trojan') {
    parts.push(`${name} = trojan`, server, String(port), `password=${q(auth.password || '')}`);
    if (!isBuiltin && tls.sni !== undefined) parts.push(`sni=${tls.sni}`);
    if (transport.type === 'ws') {
      parts.push('ws=true');
      if (transport.path) parts.push(`ws-path=${transport.path}`);
      const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
      if (host) parts.push(`ws-headers=Host:${host}`);
    }
    if (isBuiltin) {
      appendSurgeTlsParams(parts, ir);
    } else if (tls.skipCertVerify === true) {
      parts.push('skip-cert-verify=true');
    }
  } else if (protocol === 'hysteria2') {
    parts.push(`${name} = hysteria2`, server, String(port), `password=${q(auth.password || '')}`);
    if (!isBuiltin && tls.sni !== undefined) parts.push(`sni=${tls.sni}`);
    if (!isBuiltin && tls.skipCertVerify === true) parts.push('skip-cert-verify=true');
    if (pp.down) parts.push(`download-bandwidth=${pp.down}`);
    if (pp.ports) parts.push(`port-hopping=${pp.ports}`);
    if (pp.portHoppingInterval) parts.push(`port-hopping-interval=${pp.portHoppingInterval}`);
    if (String(pp.obfs || '').toLowerCase() === 'salamander' && pp.obfsPassword) {
      parts.push(`salamander-password=${q(pp.obfsPassword)}`);
    }
    if (isBuiltin) appendSurgeTlsParams(parts, ir);
  } else if (protocol === 'tuic') {
    if (isBuiltin) {
      const isTuicV5 = !auth.token && Boolean(auth.uuid) && Boolean(auth.password);
      parts.push(`${name} = ${isTuicV5 ? 'tuic-v5' : 'tuic'}`, server, String(port));
      if (isTuicV5) {
        parts.push(`password=${q(auth.password)}`);
        parts.push(`uuid=${q(auth.uuid)}`);
      } else {
        parts.push(`token=${q(auth.token || auth.uuid || auth.password || '')}`);
      }
      if (Array.isArray(tls.alpn) && tls.alpn.length > 0) parts.push(`alpn=${tls.alpn[0]}`);
      if (pp.ports) parts.push(`port-hopping=${pp.ports}`);
      if (pp.portHoppingInterval) parts.push(`port-hopping-interval=${pp.portHoppingInterval}`);
      appendSurgeTlsParams(parts, ir);
    } else {
      parts.push(`${name} = tuic`, server, String(port));
      if (auth.uuid) {
        const token = auth.password ? `${auth.uuid}:${auth.password}` : auth.uuid;
        parts.push(`token=${token}`);
      } else if (auth.password) {
        parts.push(`token=${auth.password}`);
      }
      if (tls.sni !== undefined) parts.push(`sni=${tls.sni}`);
      if (pp.congestionController) parts.push(`congestion-control=${pp.congestionController}`);
      if (pp.udpRelayMode === 'native') parts.push('udp-relay=true');
      if (Array.isArray(tls.alpn) && tls.alpn.length > 0) parts.push(`alpn=${tls.alpn.join(',')}`);
      if (tls.skipCertVerify === true) parts.push('skip-cert-verify=true');
    }
  } else if (protocol === 'snell' && isBuiltin) {
    parts.push(`${name} = snell`, server, String(port), `psk=${q(auth.psk || auth.password || '')}`);
    if (pp.version !== undefined) parts.push(`version=${pp.version}`);
    if (pp.reuse !== undefined) parts.push(`reuse=${pp.reuse}`);
    if (ir.tfo !== undefined) parts.push(`tfo=${ir.tfo}`);
    const obfsOpts = asRecord(pp.obfsOpts);
    if (obfsOpts) {
      if (obfsOpts.mode && obfsOpts.mode !== 'none') parts.push(`obfs=${obfsOpts.mode}`);
      if (obfsOpts.host) parts.push(`obfs-host=${obfsOpts.host}`);
      if (obfsOpts.uri) parts.push(`obfs-uri=${obfsOpts.uri}`);
    }
  } else if (protocol === 'anytls') {
    parts.push(`${name} = anytls`, server, String(port), `password=${q(auth.password || '')}`);
    if (isBuiltin) {
      if (pp.reuse !== undefined) parts.push(`reuse=${pp.reuse}`);
      appendSurgeTlsParams(parts, ir);
    } else {
      if (tls.sni !== undefined) parts.push(`sni=${tls.sni}`);
      if (Array.isArray(tls.alpn) && tls.alpn.length > 0) parts.push(`alpn=${tls.alpn.join(',')}`);
      if (tls.skipCertVerify === true) parts.push('skip-cert-verify=true');
    }
  } else if (protocol === 'http' || protocol === 'https') {
    parts.push(`${name} = ${protocol}`, server, String(port));
    if (isBuiltin) {
      parts.push(String(auth.username || ''), String(auth.password || ''));
      if (protocol === 'https') appendSurgeTlsParams(parts, ir);
    } else {
      if (auth.username) parts.push(`username=${auth.username}`);
      if (auth.password) parts.push(`password=${auth.password}`);
      if (protocol === 'https') parts.push('tls=true');
    }
  } else if (protocol === 'socks5') {
    const typeStr = isBuiltin && pp.socksTls ? 'socks5-tls' : 'socks5';
    parts.push(`${name} = ${typeStr}`, server, String(port));
    if (isBuiltin) {
      if (auth.username || auth.password) {
        parts.push(String(auth.username || ''), String(auth.password || ''));
      }
      if (ir.udp) parts.push('udp-relay=true');
      if (typeStr === 'socks5-tls') appendSurgeTlsParams(parts, ir);
    } else {
      if (auth.username) parts.push(`username=${auth.username}`);
      if (auth.password) parts.push(`password=${auth.password}`);
    }
  } else if (protocol === 'vless') {
    const uuid = String(auth.uuid || auth.password || '').trim();
    if (!uuid) return null;

    const rawNet = String(transport.type || 'tcp').toLowerCase();
    const normalizedNet =
      rawNet === '' || rawNet === 'tcp' || rawNet === 'raw' || rawNet === 'none'
        ? 'tcp'
        : rawNet === 'splithttp'
          ? 'xhttp'
          : rawNet;
    if (!['tcp', 'ws', 'httpupgrade', 'grpc', 'xhttp'].includes(normalizedNet)) {
      return null;
    }

    const isReality = tls.security === 'reality' || Boolean(tls.reality?.publicKey);
    const isTls = !isReality && tls.enabled === true;
    if (isReality && !tls.reality?.publicKey) {
      return null;
    }
    // Surge gRPC 必须启用 TLS 或 REALITY
    if (normalizedNet === 'grpc' && !isReality && !isTls) {
      return null;
    }

    const encryption = typeof auth.encryption === 'string' ? auth.encryption.trim() : '';
    const hasEncryption = Boolean(encryption && encryption.toLowerCase() !== 'none');

    parts.push(`${name} = vless`, server, String(port), `username=${uuid}`);

    const flow = typeof auth.flow === 'string' ? auth.flow.trim() : '';
    if (flow && normalizedNet !== 'grpc' && (hasEncryption || (normalizedNet === 'tcp' && (isReality || isTls)))) {
      parts.push(`flow=${flow}`);
    }
    if (hasEncryption) {
      parts.push(`encryption=${encryption}`);
    }

    if (normalizedNet === 'ws') {
      parts.push('ws=true');
      if (transport.path) parts.push(`ws-path=${transport.path}`);
      const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
      if (host) parts.push(`ws-headers=Host:${host}`);
    } else if (normalizedNet === 'httpupgrade') {
      parts.push('ws=true', 'ws-http-upgrade=true');
      if (transport.path) parts.push(`ws-path=${transport.path}`);
      const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
      if (host) parts.push(`ws-headers=Host:${host}`);
    } else if (normalizedNet === 'grpc') {
      parts.push('grpc=true');
      if (transport.serviceName) parts.push(`grpc-service-name=${transport.serviceName}`);
      const grpcMode = String(transport.mode || '').toLowerCase();
      if (grpcMode === 'gun' || grpcMode === 'multi') parts.push(`grpc-mode=${grpcMode}`);
      const grpcAuthority = (transport as Record<string, unknown>).authority;
      if (typeof grpcAuthority === 'string' && grpcAuthority.trim()) {
        parts.push(`grpc-authority=${grpcAuthority.trim()}`);
      }
    } else if (normalizedNet === 'xhttp') {
      parts.push('xhttp=true');
      const xhttpOpts = asRecord(transport.xhttpOpts) || {};
      const xhttpPath =
        (typeof transport.path === 'string' && transport.path) ||
        (typeof xhttpOpts.path === 'string' && xhttpOpts.path) ||
        '';
      if (xhttpPath) parts.push(`xhttp-path=${xhttpPath}`);
      const xhttpHeadersRecord = asRecord(xhttpOpts.headers) as Record<string, string | string[]> | undefined;
      const transportHeadersRecord = transport.headers as Record<string, string | string[]> | undefined;
      const xhttpHost =
        (typeof transport.host === 'string' && transport.host) ||
        (typeof xhttpOpts.host === 'string' && xhttpOpts.host) ||
        getHeaderHost(transportHeadersRecord) ||
        getHeaderHost(xhttpHeadersRecord) ||
        '';
      if (xhttpHost) parts.push(`xhttp-host=${xhttpHost}`);
      const xhttpMode = String(transport.mode || xhttpOpts.mode || '').toLowerCase();
      if (['auto', 'packet-up', 'stream-up', 'stream-one'].includes(xhttpMode)) {
        parts.push(`xhttp-mode=${xhttpMode}`);
      }
      const combinedHeaders: Record<string, unknown> = {
        ...xhttpHeadersRecord,
        ...transportHeadersRecord,
      };
      const extraHeaderPairs: string[] = [];
      for (const [k, rawVal] of Object.entries(combinedHeaders)) {
        if (k.toLowerCase() === 'host') continue;
        const val = Array.isArray(rawVal) ? rawVal[0] : rawVal;
        if (typeof val === 'string' && val.trim()) {
          extraHeaderPairs.push(`${k}:${val.trim()}`);
        }
      }
      if (extraHeaderPairs.length > 0) {
        parts.push(`xhttp-headers=${extraHeaderPairs.join('|')}`);
      }
    }

    if (isReality) {
      if (tls.sni) parts.push(`sni=${tls.sni}`);
      parts.push(`reality-public-key=${tls.reality!.publicKey}`);
      if (tls.reality?.shortId) parts.push(`reality-short-id=${tls.reality.shortId}`);
      if (tls.clientFingerprint && tls.clientFingerprint.toLowerCase() !== 'none') {
        parts.push(`client-fingerprint=${tls.clientFingerprint}`);
      }
    } else if (isTls) {
      parts.push('tls=true');
      if (Array.isArray(tls.alpn) && tls.alpn.length > 0) {
        parts.push(`alpn=${tls.alpn.join(',')}`);
      }
      appendSurgeTlsParams(parts, ir);
    }

    if (ir.udp) parts.push('udp-relay=true');
  } else {
    return null;
  }

  if (isBuiltin) {
    if (ir.dialerProxy) parts.push(`underlying-proxy=${ir.dialerProxy}`);
    if (pp.shadowTlsPassword) {
      parts.push(`shadow-tls-password=${pp.shadowTlsPassword}`);
      if (pp.shadowTlsSni) parts.push(`shadow-tls-sni=${pp.shadowTlsSni}`);
      if (pp.shadowTlsVersion) parts.push(`shadow-tls-version=${pp.shadowTlsVersion}`);
    }
    if (ir.tfo && protocol !== 'snell' && !parts.some((p) => p.startsWith('tfo='))) {
      parts.push('tfo=true');
    }
  }

  return { proxyLine: parts.join(', ') };
}
