import type { ClashProxy, NodeIR } from '@misub/core/types.js';
import { ensureNodeIR } from '@misub/core/ir';
import { sanitizeIniNodeName } from '../name-utils-ini.js';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function getHeaderHost(headers: Record<string, string | string[]> | undefined): string | undefined {
  if (!headers) return undefined;
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === 'host');
  if (!entry) return undefined;
  return Array.isArray(entry[1]) ? entry[1][0] : entry[1];
}

function normalizeQxVmessMethod(method: unknown): string {
  const normalized = String(method || '')
    .trim()
    .toLowerCase();
  if (!normalized || normalized === 'auto') return 'none';
  return normalized;
}

/**
 * 将标准 NodeIR 导出为 Quantumult X `[server_local]` 单行配置
 */
export function buildQuanxProxyLineFromIR(
  ir: NodeIR | null | undefined,
  { sanitizeTag = false, includeFastOpen = false }: { sanitizeTag?: boolean; includeFastOpen?: boolean } = {},
): string | null {
  if (!ir || !ir.server || !ir.port) return null;

  const rawName = ir.name;
  const name = sanitizeTag ? sanitizeIniNodeName(rawName, { stripQuotesAndSemicolon: true }) : rawName || 'Untitled';
  const protocol = String(ir.protocol || '').toLowerCase();
  const server = ir.server;
  const port = ir.port;
  const auth = ir.auth || {};
  const transport = ir.transport || { type: 'tcp' as const };
  const tls = ir.tls || { enabled: false, security: 'none' as const };
  const pp = (ir.protocolParams || {}) as Record<string, unknown>;
  const skipCert = tls.skipCertVerify === true;
  const sni = tls.sni;

  if (protocol === 'ss') {
    const extraParts: string[] = [];
    const plugin = typeof pp.plugin === 'string' ? pp.plugin : '';
    const opts = asRecord(pp.pluginOpts) || {};
    if (plugin === 'obfs-local' || pp.obfs) {
      extraParts.push(`obfs=${pp.obfs || opts.mode}`);
      if (pp.obfsHost || opts.host) extraParts.push(`obfs-host=${pp.obfsHost || opts.host}`);
    } else if (plugin === 'v2ray-plugin' || opts.mode === 'websocket') {
      extraParts.push(opts.tls || opts.mode === 'websocket-tls' ? 'obfs=wss' : 'obfs=ws');
      if (opts.path) extraParts.push(`obfs-uri=${opts.path}`);
      if (opts.host) extraParts.push(`obfs-host=${opts.host}`);
    }
    if (ir.udp) extraParts.push('udp-relay=true');
    if (includeFastOpen && ir.tfo) extraParts.push('fast-open=true');
    return `shadowsocks=${server}:${port}, method=${auth.cipher || 'aes-128-gcm'}, password=${auth.password || ''}${extraParts.length > 0 ? `, ${extraParts.join(', ')}` : ''}, tag=${name}`;
  }

  if (protocol === 'vmess') {
    const extraParts: string[] = [];
    const hasTlsLayer = sanitizeTag ? Boolean(tls.enabled || sni) : Boolean(tls.enabled) || sni !== undefined;
    if (transport.type === 'ws') {
      extraParts.push(hasTlsLayer ? 'obfs=wss' : 'obfs=ws');
      if (transport.path) extraParts.push(`obfs-uri=${transport.path}`);
      const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
      if (host) extraParts.push(`obfs-host=${host}`);
      else if (sanitizeTag ? sni : sni !== undefined) extraParts.push(`obfs-host=${sni}`);
    } else {
      if (hasTlsLayer) extraParts.push('over-tls=true');
      if (sanitizeTag ? sni : sni !== undefined) extraParts.push(`tls-host=${sni}`);
    }
    if (includeFastOpen && ir.tfo) extraParts.push('fast-open=true');
    if (skipCert) extraParts.push('tls-verification=false');
    return `vmess=${server}:${port}, method=${normalizeQxVmessMethod(auth.cipher)}, password=${auth.uuid || ''}${extraParts.length > 0 ? `, ${extraParts.join(', ')}` : ''}, tag=${name}`;
  }

  if (protocol === 'trojan') {
    const extraParts: string[] = [];
    if (transport.type === 'ws') {
      extraParts.push('obfs=ws');
      if (transport.path) extraParts.push(`obfs-uri=${transport.path}`);
      const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
      if (host) extraParts.push(`obfs-host=${host}`);
    } else {
      extraParts.push('over-tls=true');
    }
    if (sanitizeTag ? sni : sni !== undefined) extraParts.push(`tls-host=${sni}`);
    if (includeFastOpen && pp.obfs) extraParts.push(`obfs=${pp.obfs}, obfs-host=${pp.obfsHost || ''}`);
    if (includeFastOpen && ir.tfo) extraParts.push('fast-open=true');
    if (skipCert) extraParts.push('tls-verification=false');
    return `trojan=${server}:${port}, password=${auth.password || ''}${extraParts.length > 0 ? `, ${extraParts.join(', ')}` : ''}, tag=${name}`;
  }

  if (protocol === 'vless') {
    const extraParts = ['method=none'];
    const net = transport.type || 'tcp';
    const isReality = tls.security === 'reality' || Boolean(tls.reality);
    const hasTlsLayer = Boolean(tls.enabled) || isReality;

    if (net === 'ws') {
      extraParts.push(hasTlsLayer ? 'obfs=wss' : 'obfs=ws');
      const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
      if (host) extraParts.push(`obfs-host=${host}`);
      else if (sanitizeTag ? sni : sni !== undefined) extraParts.push(`obfs-host=${sni}`);
      if (transport.path) extraParts.push(`obfs-uri=${transport.path}`);
    } else if (net === 'grpc') {
      extraParts.push(hasTlsLayer ? 'obfs=over-tls' : 'obfs=grpc');
      if (sanitizeTag ? sni : sni !== undefined) extraParts.push(`obfs-host=${sni}`);
      if (!hasTlsLayer && transport.serviceName) extraParts.push(`obfs-uri=${transport.serviceName}`);
    } else if (net === 'xhttp') {
      extraParts.push(hasTlsLayer ? 'obfs=over-tls' : 'obfs=http');
      const xhttpHost = typeof transport.host === 'string' ? transport.host : getHeaderHost(transport.headers);
      if (xhttpHost) extraParts.push(`obfs-host=${xhttpHost}`);
      else if (sanitizeTag ? sni : sni !== undefined) extraParts.push(`obfs-host=${sni}`);
      if (!hasTlsLayer && transport.path) extraParts.push(`obfs-uri=${transport.path}`);
    } else if (hasTlsLayer) {
      extraParts.push('obfs=over-tls');
      if (sanitizeTag ? sni : sni !== undefined) extraParts.push(`obfs-host=${sni}`);
    }

    if (isReality && tls.reality) {
      if (tls.reality.publicKey) extraParts.push(`reality-base64-pubkey=${tls.reality.publicKey}`);
      if (tls.reality.shortId) extraParts.push(`reality-hex-shortid=${tls.reality.shortId}`);
    }
    if (auth.flow) extraParts.push(`vless-flow=${auth.flow}`);
    if (skipCert) extraParts.push('tls-verification=false');
    return `vless=${server}:${port}, password=${auth.uuid || ''}${extraParts.length > 0 ? `, ${extraParts.join(', ')}` : ''}, tag=${name}`;
  }

  if (protocol === 'http' || protocol === 'https') {
    const extraParts: string[] = [];
    if (protocol === 'https') extraParts.push('over-tls=true');
    if (sanitizeTag ? sni : sni !== undefined) extraParts.push(`tls-host=${sni}`);
    if (includeFastOpen && skipCert) extraParts.push('tls-verification=false');
    return `http=${server}:${port}, username=${auth.username || ''}, password=${auth.password || ''}${extraParts.length > 0 ? `, ${extraParts.join(', ')}` : ''}, tag=${name}`;
  }

  if (protocol === 'hysteria2') {
    return null;
  }

  if (protocol === 'tuic') {
    const parts: string[] = [];
    if (auth.uuid) parts.push(String(auth.uuid));
    if (auth.password) parts.push(String(auth.password));
    if (sanitizeTag ? sni : sni !== undefined) parts.push(`sni=${sni}`);
    if (pp.congestionController) parts.push(`congestion-controller=${pp.congestionController}`);
    if (pp.udpRelayMode) parts.push(`udp-relay=${pp.udpRelayMode}`);
    if (Array.isArray(tls.alpn) && tls.alpn.length > 0) parts.push(`alpn=${tls.alpn.join(',')}`);
    if (skipCert) parts.push('tls-verification=false');
    return `tuic=${server}:${port}, ${parts.join(', ')}, tag=${name}`;
  }

  if (protocol === 'anytls') {
    const extraParts = [`password=${auth.password || ''}`, 'over-tls=true'];
    extraParts.push(skipCert ? 'tls-verification=false' : 'tls-verification=true');
    if (sanitizeTag ? sni : sni !== undefined) extraParts.push(`tls-host=${sni}`);
    if (tls.reality) {
      if (tls.reality.publicKey) extraParts.push(`reality-base64-pubkey=${tls.reality.publicKey}`);
      if (tls.reality.shortId) extraParts.push(`reality-hex-shortid=${tls.reality.shortId}`);
    }
    extraParts.push(`fast-open=${ir.tfo ? 'true' : 'false'}`);
    extraParts.push(`udp-relay=${ir.udp ? 'true' : 'false'}`);
    return `anytls=${server}:${port}, ${extraParts.join(', ')}, tag=${name}`;
  }

  return null;
}

/**
 * 兼容入口：接受 NodeIR 或 ClashProxy 构建 Quantumult X 单行配置
 */
export function buildQuanxProxyLine(
  proxy: NodeIR | ClashProxy | Record<string, unknown> | null | undefined,
  options: { sanitizeTag?: boolean; includeFastOpen?: boolean } = {},
): string | null {
  const ir = ensureNodeIR(proxy);
  return ir ? buildQuanxProxyLineFromIR(ir, options) : null;
}
