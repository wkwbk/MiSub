import type { NodeIR } from '@misub/core/types.js';
import {
  resolveNodeIRWireguardAddresses,
  extractWireguardBareIpPair,
  isValidMihomoClientFingerprint,
  parseWireguardReserved,
} from '@misub/core/ir';
import { QURE_ICON_REPO } from '../constants-shared.js';
import { quoteIniValue, sanitizeIniNodeName } from '../name-utils-ini.js';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function loonQuote(value: unknown): string {
  return quoteIniValue(value, { emptyForFalsy: false });
}

function getHeaderHost(headers: Record<string, string | string[]> | undefined): string | undefined {
  if (!headers) return undefined;
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === 'host');
  if (!entry) return undefined;
  return Array.isArray(entry[1]) ? entry[1][0] : entry[1];
}

function getIconByNodeName(name: string): string | null {
  if (/港|HK|Hong Kong/i.test(name)) return `${QURE_ICON_REPO}/Hong_Kong.png`;
  if (/台|TW|Taiwan/i.test(name)) return `${QURE_ICON_REPO}/Taiwan.png`;
  if (/日|JP|Japan/i.test(name)) return `${QURE_ICON_REPO}/Japan.png`;
  if (/新|SG|Singapore|狮城/i.test(name)) return `${QURE_ICON_REPO}/Singapore.png`;
  if (/美|US|America/i.test(name)) return `${QURE_ICON_REPO}/United_States.png`;
  if (/韩|KR|Korea/i.test(name)) return `${QURE_ICON_REPO}/South_Korea.png`;
  if (/英|UK|Great Britain/i.test(name)) return `${QURE_ICON_REPO}/United_Kingdom.png`;
  if (/德|DE|Germany/i.test(name)) return `${QURE_ICON_REPO}/Germany.png`;
  if (/法|FR|France/i.test(name)) return `${QURE_ICON_REPO}/France.png`;
  if (/俄|RU|Russia/i.test(name)) return `${QURE_ICON_REPO}/Russia.png`;
  return null;
}

function appendBuiltinLoonTlsParams(parts: string[], ir: NodeIR): void {
  const tls = ir.tls;
  if (!tls) return;
  if (tls.sni) parts.push(`sni=${loonQuote(tls.sni)}`);
  if (tls.skipCertVerify === true) parts.push('skip-cert-verify=true');
  if (Array.isArray(tls.alpn) && tls.alpn.length > 0) parts.push(`alpn=${loonQuote(tls.alpn[0])}`);
  if (isValidMihomoClientFingerprint(tls.clientFingerprint)) {
    parts.push(`client-fingerprint=${loonQuote(tls.clientFingerprint)}`);
  }
}

/**
 * 将标准 NodeIR 导出为 Loon `[Proxy]` 配置行
 */
export function buildLoonProxyLineFromIR(
  ir: NodeIR | null | undefined,
  { mode = 'builtin' }: { mode?: 'builtin' | 'template' } = {},
): string | null {
  if (!ir || !ir.server || !ir.port) return null;

  const isBuiltin = mode === 'builtin';
  const name = isBuiltin ? sanitizeIniNodeName(ir.name) : ir.name || 'Untitled';
  const protocol = String(ir.protocol || '').toLowerCase();
  const server = ir.server;
  const port = ir.port;
  const auth = ir.auth || {};
  const transport = ir.transport || { type: 'tcp' as const };
  const tls = ir.tls || { enabled: false, security: 'none' as const };
  const pp = (ir.protocolParams || {}) as Record<string, unknown>;

  const parts: string[] = [];

  if (protocol === 'ss') {
    if (isBuiltin) {
      parts.push(`${name} = Shadowsocks`, server, String(port), String(auth.cipher || 'aes-128-gcm'), loonQuote(auth.password || ''));
      if (ir.udp) parts.push('udp-relay=true');
      const plugin = typeof pp.plugin === 'string' ? pp.plugin : '';
      const opts = asRecord(pp.pluginOpts) || {};
      if (plugin === 'obfs-local' || pp.obfs) {
        parts.push(`obfs-name=${pp.obfs || opts.mode}`);
        const host = pp.obfsHost || opts.host;
        if (host) parts.push(`obfs-host=${loonQuote(host)}`);
        const uri = pp.obfsUri || opts.uri;
        if (uri) parts.push(`obfs-uri=${loonQuote(uri)}`);
      } else if (plugin === 'v2ray-plugin' || opts.mode === 'websocket') {
        parts.push('transport=ws');
        if (opts.path) parts.push(`path=${loonQuote(opts.path)}`);
        if (opts.host) parts.push(`host=${loonQuote(opts.host)}`);
        if (opts.tls || opts.mode === 'websocket-tls') parts.push('over-tls=true');
      }
    } else {
      const extras: string[] = [];
      const plugin = typeof pp.plugin === 'string' ? pp.plugin : '';
      const opts = asRecord(pp.pluginOpts) || {};
      if (plugin === 'obfs-local' || pp.obfs) {
        extras.push(`obfs-name=${pp.obfs || opts.mode}`);
        const host = pp.obfsHost || opts.host;
        if (host) extras.push(`obfs-host=${host}`);
        const uri = pp.obfsUri || opts.uri;
        if (uri) extras.push(`obfs-uri=${uri}`);
      } else if (plugin === 'v2ray-plugin' || opts.mode === 'websocket') {
        extras.push('transport=ws');
        if (opts.path) extras.push(`path=${opts.path}`);
        if (opts.host) extras.push(`host=${opts.host}`);
        if (opts.tls || opts.mode === 'websocket-tls') extras.push('over-tls=true');
      }
      if (ir.udp) extras.push('udp-relay=true');
      return `${name} = Shadowsocks, ${server}, ${port}, ${auth.cipher || 'aes-128-gcm'}, ${auth.password || ''}${extras.length ? `, ${extras.join(', ')}` : ''}`;
    }
  } else if (protocol === 'vmess') {
    if (isBuiltin) {
      parts.push(`${name} = vmess`, server, String(port), String(auth.cipher || 'auto'), `"${auth.uuid || ''}"`, 'alterId=0');
      if (tls.enabled) parts.push('over-tls=true');
      if (transport.type === 'ws') {
        parts.push('transport=ws');
        if (transport.path) parts.push(`path=${loonQuote(transport.path)}`);
        const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
        if (host) parts.push(`host=${loonQuote(host)}`);
      }
      appendBuiltinLoonTlsParams(parts, ir);
    } else {
      const cipher = auth.cipher || 'auto';
      const uuid = `"${auth.uuid || ''}"`;
      const alterId = auth.alterId || 0;
      const extras: string[] = [];
      if (tls.enabled || tls.sni !== undefined) extras.push('over-tls=true');
      if (transport.type === 'ws') {
        extras.push('transport=ws');
        if (transport.path) extras.push(`path=${transport.path}`);
        const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
        if (host) extras.push(`host=${host}`);
      }
      if (tls.sni !== undefined) extras.push(`sni=${tls.sni}`);
      if (tls.skipCertVerify === true) extras.push('skip-cert-verify=true');
      const extraStr = extras.length > 0 ? `, ${extras.join(', ')}` : '';
      return `${name} = vmess, ${server}, ${port}, ${cipher}, ${uuid}, ${alterId}${extraStr}`;
    }
  } else if (protocol === 'vless') {
    if (isBuiltin) {
      parts.push(`${name} = vless`, server, String(port), `"${auth.uuid || ''}"`);
      if (auth.flow) parts.push(`flow=${loonQuote(auth.flow)}`);
      const net = transport.type && transport.type !== 'tcp' ? transport.type : '';
      if (net) {
        parts.push(`transport=${net}`);
        if (net === 'ws') {
          if (transport.path) parts.push(`path=${loonQuote(transport.path)}`);
          const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
          if (host) parts.push(`host=${loonQuote(host)}`);
        } else if (net === 'grpc') {
          if (transport.serviceName) parts.push(`grpc-service-name=${loonQuote(transport.serviceName)}`);
        } else if (net === 'xhttp') {
          if (transport.path) parts.push(`path=${loonQuote(transport.path)}`);
          const host = typeof transport.host === 'string' ? transport.host : getHeaderHost(transport.headers);
          if (host) parts.push(`host=${loonQuote(host)}`);
          if (transport.mode) parts.push(`mode=${loonQuote(transport.mode)}`);
        }
      } else {
        parts.push('transport=tcp');
      }
      if (tls.enabled || tls.security === 'reality') {
        parts.push('over-tls=true');
        if (tls.reality) {
          parts.push('reality=true');
          if (tls.reality.publicKey) parts.push(`public-key=${loonQuote(tls.reality.publicKey)}`);
          if (tls.reality.shortId) parts.push(`short-id=${loonQuote(tls.reality.shortId)}`);
        }
      }
      appendBuiltinLoonTlsParams(parts, ir);
    } else {
      const extras: string[] = [String(auth.uuid || '')];
      const net = transport.type && transport.type !== 'tcp' ? transport.type : '';
      if (net) extras.push(`transport=${net}`);
      if (net === 'ws') {
        if (transport.path) extras.push(`path=${transport.path}`);
        const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
        if (host) extras.push(`host=${host}`);
      } else if (net === 'grpc') {
        if (transport.serviceName) extras.push(`grpc-service-name=${transport.serviceName}`);
      } else if (net === 'xhttp') {
        if (transport.path) extras.push(`path=${transport.path}`);
        const host = typeof transport.host === 'string' ? transport.host : getHeaderHost(transport.headers);
        if (host) extras.push(`host=${host}`);
        if (transport.mode) extras.push(`mode=${transport.mode}`);
      }
      if (auth.flow) extras.push(`flow=${auth.flow}`);
      if (tls.enabled || tls.sni !== undefined) extras.push('over-tls=true');
      if (tls.reality) {
        extras.push('reality=true');
        if (tls.reality.publicKey) extras.push(`public-key=${tls.reality.publicKey}`);
        if (tls.reality.shortId) extras.push(`short-id=${tls.reality.shortId}`);
      }
      if (tls.sni !== undefined) extras.push(`sni=${tls.sni}`);
      if (tls.skipCertVerify === true) extras.push('skip-cert-verify=true');
      return `${name} = vless, ${server}, ${port}, ${extras.join(', ')}`;
    }
  } else if (protocol === 'trojan') {
    if (isBuiltin) {
      parts.push(`${name} = trojan`, server, String(port), loonQuote(auth.password || ''));
      if (transport.type === 'ws') {
        parts.push('transport=ws');
        if (transport.path) parts.push(`path=${loonQuote(transport.path)}`);
        const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
        if (host) parts.push(`host=${loonQuote(host)}`);
      }
      appendBuiltinLoonTlsParams(parts, ir);
    } else {
      const extras: string[] = [String(auth.password || '')];
      if (transport.type === 'ws') {
        extras.push('transport=ws');
        if (transport.path) extras.push(`path=${transport.path}`);
        const host = getHeaderHost(transport.headers) || (typeof transport.host === 'string' ? transport.host : '');
        if (host) extras.push(`host=${host}`);
      }
      if (tls.sni !== undefined) extras.push(`sni=${tls.sni}`);
      if (tls.skipCertVerify === true) extras.push('skip-cert-verify=true');
      return `${name} = trojan, ${server}, ${port}, ${extras.join(', ')}`;
    }
  } else if (protocol === 'hysteria2') {
    if (isBuiltin) {
      parts.push(`${name} = hysteria2`, server, String(port), loonQuote(auth.password || ''));
      if (String(pp.obfs || '').toLowerCase() === 'salamander' && pp.obfsPassword) {
        parts.push(`salamander-password=${loonQuote(pp.obfsPassword)}`);
      }
      const downVal = Number.parseInt(String(pp.down || ''), 10);
      if (Number.isFinite(downVal) && downVal > 0) parts.push(`download-bandwidth=${downVal}`);
      appendBuiltinLoonTlsParams(parts, ir);
    } else {
      const extras: string[] = [String(auth.password || '')];
      if (tls.sni !== undefined) extras.push(`sni=${tls.sni}`);
      if (tls.skipCertVerify === true) extras.push('skip-cert-verify=true');
      if (Array.isArray(tls.alpn) && tls.alpn.length > 0) extras.push(`alpn=${tls.alpn.join(',')}`);
      return `${name} = hysteria2, ${server}, ${port}, ${extras.join(', ')}`;
    }
  } else if (protocol === 'tuic') {
    if (isBuiltin) {
      parts.push(`${name} = tuic`, server, String(port), loonQuote(auth.token || auth.uuid || ''));
      if (auth.password) parts.push(`password=${loonQuote(auth.password)}`);
      appendBuiltinLoonTlsParams(parts, ir);
    } else {
      const extras = ['version=5'];
      if (tls.sni !== undefined) extras.push(`sni=${tls.sni}`);
      if (tls.skipCertVerify === true) extras.push('skip-cert-verify=true');
      if (Array.isArray(tls.alpn) && tls.alpn.length > 0) extras.push(`alpn=${tls.alpn.join(',')}`);
      extras.push(`congestion-control=${pp.congestionController || 'bbr'}`);
      if (pp.udpRelayMode) extras.push(`udp-relay-mode=${pp.udpRelayMode}`);
      extras.push('reduce-rtt=true');
      if (pp.fastOpen) extras.push('fast-open=true');
      return `${name} = tuic, ${server}, ${port}, ${auth.password || ''}, ${auth.uuid || ''}, ${extras.join(', ')}`;
    }
  } else if (protocol === 'wireguard') {
    const addresses = resolveNodeIRWireguardAddresses(pp);
    const { ipv4, ipv6 } = extractWireguardBareIpPair(addresses);
    if (isBuiltin) {
      parts.push(`${name} = wireguard`, server, String(port), String(auth.privateKey || ''));
      if (ipv4) parts.push(`self-ip=${ipv4}`);
      if (auth.publicKey) parts.push(`public-key=${auth.publicKey}`);
      if (pp.mtu !== undefined) parts.push(`mtu=${pp.mtu}`);
      if (pp.reserved !== undefined) {
        const reserved = Array.isArray(pp.reserved) ? pp.reserved.join('/') : String(pp.reserved);
        parts.push(`client-id=${reserved}`);
      }
    } else {
      if (!auth.privateKey || !auth.publicKey) return null;
      const extras: string[] = [];
      if (ipv4) extras.push(`interface-ip=${ipv4}`);
      if (ipv6) extras.push(`interface-ipV6=${ipv6}`);
      extras.push(`private-key="${auth.privateKey}"`);
      if (pp.mtu !== undefined) extras.push(`mtu=${pp.mtu}`);
      if (pp.dns) {
        const dnsList = Array.isArray(pp.dns) ? pp.dns.filter(Boolean) : [String(pp.dns)];
        const dns4 = dnsList.find((dns) => !String(dns).includes(':'));
        const dns6 = dnsList.find((dns) => String(dns).includes(':'));
        if (dns4) extras.push(`dns=${dns4}`);
        if (dns6) extras.push(`dnsV6=${dns6}`);
      }
      const peer: string[] = [`public-key="${auth.publicKey}"`];
      if (auth.presharedKey) peer.push(`preshared-key="${auth.presharedKey}"`);
      const parsedReserved = parseWireguardReserved(pp.reserved);
      if (parsedReserved?.length) peer.push(`reserved=[${parsedReserved.join(',')}]`);
      if (pp.allowedIps) {
        const allowedIps = Array.isArray(pp.allowedIps) ? pp.allowedIps.join(', ') : String(pp.allowedIps);
        peer.push(`allowed-ips="${allowedIps}"`);
      } else {
        peer.push(ipv6 ? 'allowed-ips="0.0.0.0/0, ::/0"' : 'allowed-ips="0.0.0.0/0"');
      }
      const endpointHost = String(server).includes(':') && !String(server).startsWith('[') ? `[${server}]` : server;
      peer.push(`endpoint=${endpointHost}:${port}`);
      extras.push(`peers=[{${peer.join(',')}}]`);
      return `${name} = wireguard,${extras.join(',')}`;
    }
  } else if (protocol === 'anytls') {
    if (isBuiltin) {
      parts.push(`${name} = anytls`, server, String(port), loonQuote(auth.password || ''));
      appendBuiltinLoonTlsParams(parts, ir);
    } else {
      const extras: string[] = [String(auth.password || '')];
      if (tls.sni !== undefined) extras.push(`sni=${tls.sni}`);
      if (Array.isArray(tls.alpn) && tls.alpn.length > 0) extras.push(`alpn=${tls.alpn.join(',')}`);
      if (tls.skipCertVerify === true) extras.push('skip-cert-verify=true');
      return `${name} = anytls, ${server}, ${port}, ${extras.join(', ')}`;
    }
  } else if (protocol === 'snell' && isBuiltin) {
    parts.push(`${name} = snell`, server, String(port));
    if (auth.psk || auth.password) parts.push(`psk=${loonQuote(auth.psk || auth.password)}`);
    if (pp.version !== undefined) parts.push(`version=${pp.version}`);
    if (pp.reuse !== undefined) parts.push(`reuse=${pp.reuse}`);
    if (ir.tfo !== undefined) parts.push(`tfo=${ir.tfo}`);
    const obfsOpts = asRecord(pp.obfsOpts);
    if (obfsOpts) {
      if (obfsOpts.mode && obfsOpts.mode !== 'none') parts.push(`obfs=${loonQuote(obfsOpts.mode)}`);
      if (obfsOpts.host) parts.push(`obfs-host=${loonQuote(obfsOpts.host)}`);
    }
  } else {
    return null;
  }

  if (ir.tfo && protocol !== 'snell' && !parts.some((p) => p.startsWith('fast-open=') || p.startsWith('tfo='))) {
    parts.push('fast-open=true');
  }

  const iconUrl = getIconByNodeName(ir.name);
  if (iconUrl) parts.push(`icon=${iconUrl}`);

  return parts.join(', ');
}
