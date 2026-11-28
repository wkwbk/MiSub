import type { NodeIR } from '@misub/core/types.js';
import {
  resolveNodeIRWireguardAddresses,
  extractWireguardBareIpPair,
} from '@misub/core/ir';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function s(val: unknown): string {
  if (val === undefined || val === null) return '';
  return String(val)
    .replace(/[\r\n]/g, '')
    .trim();
}

function getHeaderHost(headers: Record<string, string | string[]> | undefined): string | undefined {
  if (!headers) return undefined;
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === 'host');
  if (!entry) return undefined;
  return Array.isArray(entry[1]) ? entry[1][0] : entry[1];
}

interface EgernTlsConfig {
  skip_tls_verify: boolean;
  sni: string;
  reality?: {
    public_key: string;
    short_id: string;
  };
}

interface EgernTransportConfig {
  wss?: { path: string; headers: Record<string, unknown>; skip_tls_verify: boolean; sni: string };
  ws?: { path: string; headers: Record<string, unknown> };
  grpc?: { service_name: string };
  h2?: { path: string; host: string[] };
  tls?: EgernTlsConfig;
}

function mapTransportFromIR(ir: NodeIR): EgernTransportConfig | undefined {
  const transportSpec = ir.transport || { type: 'tcp' as const };
  const network = String(transportSpec.type || 'tcp').toLowerCase();
  const tlsSpec = ir.tls;
  const transport: EgernTransportConfig = {};

  const reality = tlsSpec?.reality;
  const tls: EgernTlsConfig | null =
    tlsSpec?.enabled || Boolean(reality)
      ? {
          skip_tls_verify: Boolean(tlsSpec?.skipCertVerify),
          sni: s(tlsSpec?.sni ?? ir.server),
        }
      : null;

  if (network === 'ws') {
    const wsHeaders = (transportSpec.headers || {}) as Record<string, unknown>;
    if (tls) {
      transport.wss = {
        path: s(transportSpec.path || '/'),
        headers: wsHeaders,
        ...tls,
      };
    } else {
      transport.ws = {
        path: s(transportSpec.path || '/'),
        headers: wsHeaders,
      };
    }
  } else if (network === 'grpc') {
    transport.grpc = {
      service_name: s(transportSpec.serviceName || 'grpc'),
    };
    if (tls) transport.tls = tls;
  } else if (network === 'h2') {
    transport.h2 = {
      path: s(transportSpec.path || '/'),
      host: Array.isArray(transportSpec.host)
        ? transportSpec.host.map((h) => s(h))
        : [s(transportSpec.host || ir.server)],
    };
    if (tls) transport.tls = tls;
  } else {
    if (tls) transport.tls = tls;
  }

  if (transport.tls && reality) {
    transport.tls.reality = {
      public_key: s(reality.publicKey),
      short_id: s(reality.shortId),
    };
  }

  return Object.keys(transport).length > 0 ? transport : undefined;
}

/**
 * 将标准 NodeIR 导出为 Egern 代理对象
 */
export function buildEgernProxyFromIR(ir: NodeIR | null | undefined): Record<string, Record<string, unknown>> | null {
  if (!ir || !ir.server || !ir.port) return null;

  const protocol = s(ir.protocol).toLowerCase();
  const name = s(ir.name);
  const server = s(ir.server);
  const auth = ir.auth || {};
  const transportSpec = ir.transport || { type: 'tcp' as const };
  const tlsSpec = ir.tls || { enabled: false, security: 'none' as const };
  const pp = (ir.protocolParams || {}) as Record<string, unknown>;
  const password = s(auth.password);
  const uuid = s(auth.uuid);

  if (protocol === 'trojan') {
    const trojanObj: Record<string, unknown> = {
      name,
      server,
      port: ir.port,
      password,
      skip_tls_verify: Boolean(tlsSpec.skipCertVerify),
    };
    const sni = s(tlsSpec.sni ?? ir.server);
    if (sni) trojanObj.sni = sni;

    if (transportSpec.type === 'ws') {
      const websocket: Record<string, unknown> = {
        enabled: true,
        path: s(transportSpec.path || '/'),
      };
      const host = s(
        getHeaderHost(transportSpec.headers) || (typeof transportSpec.host === 'string' ? transportSpec.host : ''),
      );
      if (host) websocket.host = host;
      trojanObj.websocket = websocket;
    } else {
      const transport = mapTransportFromIR(ir);
      if (transport) trojanObj.transport = transport;
    }
    return { trojan: trojanObj };
  }

  if (protocol === 'vless') {
    const vlessObj: Record<string, unknown> = {
      name,
      server,
      port: ir.port,
      user_id: uuid,
    };
    if (auth.flow) {
      vlessObj.flow = auth.flow.includes('vision') ? 'xtls-rprx-vision' : s(auth.flow);
    }
    const transport = mapTransportFromIR(ir);
    if (transport) vlessObj.transport = transport;
    return { vless: vlessObj };
  }

  if (protocol === 'vmess') {
    const vmessObj: Record<string, unknown> = {
      name,
      server,
      port: ir.port,
      user_id: uuid,
      security: s(auth.cipher || 'auto'),
    };
    const transport = mapTransportFromIR(ir);
    if (transport) vmessObj.transport = transport;
    return { vmess: vmessObj };
  }

  if (protocol === 'ss') {
    const ssObj: Record<string, unknown> = {
      name,
      server,
      port: ir.port,
      method: s(auth.cipher),
      password,
    };
    const pluginOpts = asRecord(pp.pluginOpts) || {};
    if (pp.plugin === 'obfs') {
      ssObj.obfs = s(pluginOpts.mode || 'http');
      ssObj.obfs_host = s(pluginOpts.host || ir.server);
    } else if (pp.plugin === 'v2ray-plugin' || pluginOpts.mode === 'websocket') {
      const isTls = Boolean(pluginOpts.tls || pluginOpts.mode === 'websocket-tls');
      ssObj.transport = isTls
        ? {
            wss: {
              path: s(pluginOpts.path || '/'),
              headers: pluginOpts.host ? { Host: s(pluginOpts.host) } : {},
              sni: s(tlsSpec.sni ?? pluginOpts.host ?? ir.server),
              skip_tls_verify: Boolean(tlsSpec.skipCertVerify),
            },
          }
        : {
            ws: {
              path: s(pluginOpts.path || '/'),
              headers: pluginOpts.host ? { Host: s(pluginOpts.host) } : {},
            },
          };
    }
    return { shadowsocks: ssObj };
  }

  if (protocol === 'hysteria2') {
    const hy2Obj: Record<string, unknown> = {
      name,
      server,
      port: ir.port,
      auth: password,
      skip_tls_verify: Boolean(tlsSpec.skipCertVerify),
    };
    const sni = s(tlsSpec.sni ?? ir.server);
    if (sni) hy2Obj.sni = sni;
    if (s(pp.obfs).toLowerCase() === 'salamander' && pp.obfsPassword) {
      hy2Obj.obfs = 'salamander';
      hy2Obj.obfs_password = s(pp.obfsPassword);
    }
    const upVal = Number.parseInt(String(pp.up || ''), 10);
    if (Number.isFinite(upVal) && upVal > 0) hy2Obj.up = upVal;
    const downVal = Number.parseInt(String(pp.down || ''), 10);
    if (Number.isFinite(downVal) && downVal > 0) hy2Obj.down = downVal;
    return { hysteria2: hy2Obj };
  }

  if (protocol === 'tuic') {
    const tuicObj: Record<string, unknown> = {
      name,
      server,
      port: ir.port,
      uuid,
      password,
      version: 5,
      congestion_control: s(pp.congestionController || 'bbr'),
      skip_tls_verify: Boolean(tlsSpec.skipCertVerify),
    };
    const sni = s(tlsSpec.sni ?? ir.server);
    if (sni) tuicObj.sni = sni;
    if (Array.isArray(tlsSpec.alpn) && tlsSpec.alpn.length > 0) tuicObj.alpn = [...tlsSpec.alpn];
    if (pp.udpRelayMode) tuicObj.udp_relay_mode = s(pp.udpRelayMode);
    return { tuic: tuicObj };
  }

  if (protocol === 'anytls') {
    const anytlsObj: Record<string, unknown> = {
      name,
      server,
      port: ir.port,
      password,
      udp_relay: Boolean(ir.udp),
    };
    const sni = s(tlsSpec.sni ?? ir.server);
    if (sni) anytlsObj.sni = sni;
    return { anytls: anytlsObj };
  }

  if (protocol === 'wireguard') {
    const addresses = resolveNodeIRWireguardAddresses(pp);
    const { ipv4, ipv6 } = extractWireguardBareIpPair(addresses);
    const wgObj: Record<string, unknown> = {
      name,
      server,
      port: ir.port,
      private_key: s(auth.privateKey),
      public_key: s(auth.publicKey),
    };
    if (ipv4) wgObj.ip = ipv4;
    if (ipv6) wgObj.ipv6 = ipv6;
    if (auth.presharedKey) wgObj.preshared_key = s(auth.presharedKey);
    if (pp.mtu !== undefined) wgObj.mtu = Number(pp.mtu);
    return { wireguard: wgObj };
  }

  const inner: Record<string, unknown> = {
    name,
    server,
    port: ir.port,
  };
  if (ir.tfo) inner.tcp_fast_open = true;

  return { [protocol]: inner };
}
