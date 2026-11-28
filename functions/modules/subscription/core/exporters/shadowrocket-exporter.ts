import type { ClashProxy, NodeIR } from '@misub/core/types.js';
import { ensureNodeIR, isValidMihomoClientFingerprint } from '@misub/core/ir';
import { buildIniWireGuardSectionFromIR } from './surge-exporter.js';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function getHeaderHost(headers: Record<string, string | string[]> | undefined): string | undefined {
  if (!headers) return undefined;
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === 'host');
  if (!entry) return undefined;
  return Array.isArray(entry[1]) ? entry[1][0] : entry[1];
}

function scalar(value: unknown): string {
  return String(value ?? '')
    .replace(/[\r\n]/g, ' ')
    .replace(/[,="\\]/g, ' ')
    .trim();
}

function policyName(value: unknown): string {
  const name = scalar(value);
  return name || 'Untitled';
}

function appendCommonTls(parts: string[], ir: NodeIR, defaultTls = false): void {
  const tls = ir.tls;
  const hasTls = Boolean(tls?.enabled || defaultTls);
  if (hasTls) parts.push('tls=true');
  if (tls?.sni) parts.push(`peer=${scalar(tls.sni)}`);
  if (tls?.skipCertVerify === true) parts.push('allowInsecure=1');
  if (Array.isArray(tls?.alpn) && tls.alpn.length > 0) parts.push(`alpn=${scalar(tls.alpn[0])}`);
  if (isValidMihomoClientFingerprint(tls?.clientFingerprint)) {
    parts.push(`fp=${scalar(tls?.clientFingerprint)}`);
  }
}

/**
 * 将标准 NodeIR 导出为 Shadowrocket 配置行与可选 WireGuard section
 */
export function buildShadowrocketProxyFromIR(
  ir: NodeIR | null | undefined,
  displayName: string | undefined = ir?.name,
): { proxyLine: string; wireguardSection?: string } | null {
  if (!ir || !ir.server || !ir.port) return null;

  const protocol = String(ir.protocol || '').toLowerCase();
  const server = scalar(ir.server);
  const port = Number(ir.port);
  if (!server || !Number.isInteger(port) || port < 1 || port > 65535) return null;

  const name = policyName(displayName);
  const auth = ir.auth || {};
  const transport = ir.transport || { type: 'tcp' as const };
  const tls = ir.tls || { enabled: false, security: 'none' as const };
  const pp = (ir.protocolParams || {}) as Record<string, unknown>;
  const parts: string[] = [];

  if (protocol === 'ss') {
    if (!auth.cipher || !auth.password) return null;
    parts.push('ss', server, String(port), `method=${scalar(auth.cipher)}`, `password=${auth.password}`);
    const opts = asRecord(pp.pluginOpts) || {};
    if (pp.plugin === 'obfs-local' || opts.mode === 'http' || opts.mode === 'tls' || pp.obfs) {
      const mode = opts.mode || pp.obfs;
      if (mode) parts.push(`obfs=${scalar(mode)}`);
      const host = opts.host || pp.obfsHost;
      if (host) parts.push(`obfs-host=${scalar(host)}`);
      const uri = opts.uri || pp.obfsUri;
      if (uri) parts.push(`obfs-uri=${scalar(uri)}`);
    } else if (pp.plugin === 'v2ray-plugin' || opts.mode === 'websocket') {
      parts.push('obfs=websocket');
      if (opts.path) parts.push(`obfs-uri=${scalar(opts.path)}`);
      if (opts.host) parts.push(`obfs-host=${scalar(opts.host)}`);
      if (opts.tls || opts.mode === 'websocket-tls') parts.push('tls=true');
    }
  } else if (protocol === 'ssr') {
    parts.push(
      'ssr',
      server,
      String(port),
      `protocol=${scalar(pp.ssrProtocol || 'origin')}`,
      `method=${scalar(auth.cipher || 'aes-256-cfb')}`,
      `obfs=${scalar(pp.obfs || 'plain')}`,
      `password=${auth.password || ''}`,
    );
    if (pp.protocolParam) parts.push(`protocol-param=${scalar(pp.protocolParam)}`);
    if (pp.obfsParam) parts.push(`obfs-param=${scalar(pp.obfsParam)}`);
  } else if (protocol === 'vmess') {
    if (!auth.uuid) return null;
    parts.push(
      'vmess',
      server,
      String(port),
      `method=${scalar(auth.cipher || 'auto')}`,
      `password=${auth.uuid}`,
      `alterId=${Number(auth.alterId) || 0}`,
    );
    appendCommonTls(parts, ir, false);
    const net = transport.type || 'tcp';
    if (net === 'ws') {
      parts.push('obfs=websocket', `obfs-uri=${scalar(transport.path || '/')}`);
      const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
      if (host) parts.push(`obfs-host=${scalar(host)}`);
    } else if (net === 'grpc') {
      parts.push('obfs=grpc', `obfs-uri=${scalar(transport.serviceName || '')}`);
    }
  } else if (protocol === 'vless') {
    if (!auth.uuid) return null;
    parts.push('vless', server, String(port), `password=${auth.uuid}`);
    appendCommonTls(parts, ir, false);
    if (auth.flow === 'xtls-rprx-vision') {
      parts.push('xtls=2');
    }
    if (tls.reality?.publicKey) {
      parts.push(`pbk=${scalar(tls.reality.publicKey)}`);
      if (tls.reality.shortId) parts.push(`sid=${scalar(tls.reality.shortId)}`);
      if (tls.reality.spiderX) parts.push(`spx=${scalar(tls.reality.spiderX)}`);
    }
    const net = transport.type || 'tcp';
    if (net === 'ws') {
      parts.push('obfs=websocket', `obfs-uri=${scalar(transport.path || '/')}`);
      const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
      if (host) parts.push(`obfs-host=${scalar(host)}`);
    } else if (net === 'grpc') {
      parts.push('obfs=grpc', `obfs-uri=${scalar(transport.serviceName || '')}`);
    }
  } else if (protocol === 'trojan') {
    if (!auth.password) return null;
    parts.push('trojan', server, String(port), `password=${auth.password}`);
    appendCommonTls(parts, ir, true);
    const net = transport.type || 'tcp';
    if (net === 'ws') {
      parts.push('obfs=websocket', `obfs-uri=${scalar(transport.path || '/')}`);
      const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
      if (host) parts.push(`obfs-host=${scalar(host)}`);
    } else if (net === 'grpc') {
      parts.push('obfs=grpc', `obfs-uri=${scalar(transport.serviceName || '')}`);
    }
  } else if (protocol === 'hysteria2') {
    parts.push('hysteria2', server, String(port), `password=${auth.password || ''}`);
    appendCommonTls(parts, ir, true);
    if (String(pp.obfs || '').toLowerCase() === 'salamander' && pp.obfsPassword) {
      parts.push('obfs=salamander', `obfs-password=${pp.obfsPassword}`);
    }
    if (pp.ports) parts.push(`mport=${scalar(pp.ports)}`);
    if (pp.down) parts.push(`download-bandwidth=${scalar(pp.down)}`);
  } else if (protocol === 'tuic') {
    parts.push('tuic', server, String(port));
    if (auth.uuid) {
      parts.push(`uuid=${auth.uuid}`);
      if (auth.password) parts.push(`password=${auth.password}`);
    } else if (auth.token) {
      parts.push(`token=${auth.token}`);
    } else if (auth.password) {
      parts.push(`password=${auth.password}`);
    }
    appendCommonTls(parts, ir, true);
    if (pp.congestionController) parts.push(`congestion-controller=${scalar(pp.congestionController)}`);
  } else if (protocol === 'anytls') {
    parts.push('anytls', server, String(port), `password=${auth.password || ''}`);
    appendCommonTls(parts, ir, true);
  } else if (protocol === 'http' || protocol === 'https' || protocol === 'socks5') {
    const scheme =
      protocol === 'http' && tls.enabled
        ? 'https'
        : protocol === 'socks5' && (pp.socksTls || tls.enabled)
          ? 'socks5-tls'
          : protocol;
    parts.push(scheme, server, String(port));
    if (auth.username || auth.password) {
      parts.push(scalar(auth.username || ''), String(auth.password || ''));
    }
    if ((scheme === 'https' || scheme === 'socks5-tls') && tls.skipCertVerify) {
      parts.push('skip-common-name-verify=true');
    }
  } else if (protocol === 'wireguard') {
    const sectionName = `WG_${name.replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]/g, '_')}`;
    return {
      proxyLine: `${name} = wireguard, section-name=${sectionName}`,
      wireguardSection: buildIniWireGuardSectionFromIR(ir, {
        name,
        sectionName,
        defaultDns: '8.8.8.8, 1.1.1.1',
        defaultAllowedIps: '0.0.0.0/0, ::/0',
        quoteSingleAllowedIp: true,
        includeClientId: false,
      }),
    };
  } else {
    return null;
  }

  if (ir.tfo !== undefined) parts.push(`tfo=${ir.tfo ? 1 : 0}`);
  if (!['http', 'https', 'socks5'].includes(protocol) && ir.udp !== undefined) {
    parts.push(`udp=${ir.udp ? 1 : 0}`);
  }

  return { proxyLine: `${name} = ${parts.join(', ')}` };
}

/**
 * 兼容入口：接受 NodeIR 或 ClashProxy 导出为 Shadowrocket 配置
 */
export function renderShadowrocketProxy(
  proxy: NodeIR | ClashProxy | null | undefined,
  displayName?: string,
): { proxyLine: string; wireguardSection?: string } | null {
  const ir = ensureNodeIR(proxy);
  return ir ? buildShadowrocketProxyFromIR(ir, displayName ?? ir.name) : null;
}
