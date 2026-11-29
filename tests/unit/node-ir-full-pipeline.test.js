import { describe, expect, it } from 'vitest';
import * as yaml from 'js-yaml';
import {
  clashProxyToNodeIR,
  nodeIRsToUrls,
  nodeIRToClashProxy,
  nodeIRToUrl,
  parseTextToNodeIRs,
  parseUrlsToNodeIRs,
  parseUrlToNodeIR,
  VALID_MIHOMO_CLIENT_FINGERPRINTS,
} from '@misub/core/ir';
import { NODE_IR_PROTOCOLS } from '@misub/core/schemas';
import {
  generateBuiltinClashConfig,
  generateProxiesOnly,
} from '../../functions/modules/subscription/adapters/generators/builtin-clash-generator.js';
import { generateBuiltinSingboxConfig } from '../../functions/modules/subscription/adapters/generators/builtin-singbox-generator.js';
import { generateBuiltinSurgeConfig } from '../../functions/modules/subscription/adapters/generators/builtin-surge-generator.js';
import { generateBuiltinLoonConfig } from '../../functions/modules/subscription/adapters/generators/builtin-loon-generator.js';
import { generateBuiltinQuanxConfig } from '../../functions/modules/subscription/adapters/generators/builtin-quanx-generator.js';
import { generateBuiltinShadowrocketConfig } from '../../functions/modules/subscription/adapters/generators/builtin-shadowrocket-generator.js';
import { generateBuiltinEgernConfig } from '../../functions/modules/subscription/adapters/generators/builtin-egern-generator.js';
import {
  renderClashFromIniTemplate,
  renderLoonFromIniTemplate,
  renderQuanxFromIniTemplate,
  renderSingboxFromIniTemplate,
  renderSurgeFromIniTemplate,
} from '../../functions/modules/subscription/templates/template-pipeline.js';
import { renderShadowrocketFromTemplateModel } from '../../functions/modules/subscription/templates/renderers/render-shadowrocket.js';
import { renderEgernFromTemplateModel } from '../../functions/modules/subscription/templates/renderers/render-egern.js';
import { buildOptimizedIniTemplateModel } from '../../functions/modules/subscription/templates/template-pipeline-core.js';
import { getBuiltinTemplate } from '../../functions/modules/subscription/templates/builtin-template-registry.js';
import { ProcessorService } from '../../functions/services/processor-service.js';

/**
 * 严格校验 Clash/Mihomo proxy 对象必须满足 Mihomo Go mapstructure 反序列化契约：
 * - WireGuard `ip` / `ipv6` 必须是裸单 IP 字符串，不得为数组、不得含 `/CIDR`、不得含方括号
 * - WireGuard 预共享密钥必须使用 `pre-shared-key`，禁止输出 `preshared-key` / `local-address`
 * - `client-fingerprint` 必须属于 Mihomo 支持集合，且开启 `ech-opts.enable` 时不得存在
 * - 内部 `metadata` 禁止泄露
 */
function assertValidMihomoProxy(proxy, context = '') {
  expect(proxy, `${context}: proxy must be an object`).toBeTruthy();
  expect(typeof proxy.name, `${context}: name must be string`).toBe('string');
  expect(proxy.name.length, `${context}: name must be non-empty`).toBeGreaterThan(0);
  expect(typeof proxy.type, `${context}: type must be string`).toBe('string');
  expect(typeof proxy.server, `${context}: server must be string`).toBe('string');
  expect(Number.isInteger(proxy.port) && proxy.port >= 1 && proxy.port <= 65535, `${context}: invalid port`).toBe(true);
  expect(proxy.metadata, `${context}: metadata must not leak`).toBeUndefined();

  if (proxy.udp !== undefined) expect(typeof proxy.udp, `${context}: udp must be boolean`).toBe('boolean');
  if (proxy.tfo !== undefined) expect(typeof proxy.tfo, `${context}: tfo must be boolean`).toBe('boolean');
  if (proxy.tls !== undefined) expect(typeof proxy.tls, `${context}: tls must be boolean`).toBe('boolean');
  if (proxy['skip-cert-verify'] !== undefined) {
    expect(typeof proxy['skip-cert-verify'], `${context}: skip-cert-verify must be boolean`).toBe('boolean');
  }

  if (proxy['ech-opts']?.enable) {
    expect(
      proxy['client-fingerprint'],
      `${context} (${proxy.name}): client-fingerprint must be stripped when ECH is enabled`,
    ).toBeUndefined();
  }
  if (proxy['client-fingerprint'] !== undefined) {
    expect(typeof proxy['client-fingerprint'], `${context}: client-fingerprint must be string`).toBe('string');
    expect(
      VALID_MIHOMO_CLIENT_FINGERPRINTS.has(proxy['client-fingerprint'].trim().toLowerCase()),
      `${context} (${proxy.name}): invalid client-fingerprint "${proxy['client-fingerprint']}"`,
    ).toBe(true);
  }

  if (proxy.type === 'wireguard') {
    if (proxy.ip !== undefined) {
      expect(typeof proxy.ip, `${context} (${proxy.name}): wireguard ip must be string`).toBe('string');
      expect(proxy.ip.includes('/'), `${context}: wireguard ip must not include CIDR`).toBe(false);
      expect(proxy.ip.includes(':'), `${context}: wireguard ip must be IPv4`).toBe(false);
    }
    if (proxy.ipv6 !== undefined) {
      expect(typeof proxy.ipv6, `${context} (${proxy.name}): wireguard ipv6 must be string`).toBe('string');
      expect(proxy.ipv6.includes('/'), `${context}: wireguard ipv6 must not include CIDR`).toBe(false);
      expect(proxy.ipv6.startsWith('[') || proxy.ipv6.endsWith(']'), `${context}: ipv6 must not have brackets`).toBe(false);
      expect(proxy.ipv6.includes(':'), `${context}: wireguard ipv6 must contain ':'`).toBe(true);
    }
    expect(proxy['local-address'], `${context}: local-address must not be emitted`).toBeUndefined();
    expect(proxy['preshared-key'], `${context}: preshared-key must not be emitted`).toBeUndefined();
    if (proxy['pre-shared-key'] !== undefined) {
      expect(typeof proxy['pre-shared-key'], `${context}: pre-shared-key must be string`).toBe('string');
    }
    if (proxy.reserved !== undefined) {
      expect(Array.isArray(proxy.reserved) || typeof proxy.reserved === 'string').toBe(true);
    }
  }
}

const b64 = (v) => Buffer.from(v, 'utf8').toString('base64');
const b64u = (v) => b64(v).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

const ALL_18_PROTOCOL_SAMPLES = [
  {
    protocol: 'ss',
    url: `ss://${b64('2022-blake3-aes-256-gcm:secret123')}@ss.example.com:8388?plugin=${encodeURIComponent('v2ray-plugin;mode=websocket;host=cdn.example.com;path=/ssws;tls')}`,
    hash: '#SS-2022',
  },
  {
    protocol: 'ssr',
    url: `ssr://${b64u(`ssr.example.com:8443:auth_aes128_sha1:chacha20-ietf:tls1.2_ticket_auth:${b64u('ssrpass')}/?obfsparam=${b64u('bing.com')}&protoparam=${b64u('32:tok')}&remarks=${b64u('SSR-Node')}`)}`,
    hash: '',
  },
  {
    protocol: 'vmess',
    url: `vmess://${b64(
      JSON.stringify({
        v: '2',
        ps: 'VMess-WS-ECH',
        add: 'vm.example.com',
        port: '443',
        id: '11111111-1111-4111-8111-111111111111',
        aid: '0',
        scy: 'auto',
        net: 'ws',
        type: 'none',
        host: 'vm-front.example.com',
        path: '/vmws',
        tls: 'tls',
        sni: 'vm-sni.example.com',
        fp: 'chrome',
        alpn: 'h2,http/1.1',
        ech: 'cloudflare-ech.com',
      }),
    )}`,
    hash: '',
  },
  {
    protocol: 'vless',
    url: `vless://22222222-2222-4222-8222-222222222222@vless.example.com:443?encryption=none&type=xhttp&path=%2Fxhttp&host=xh.example.com&mode=stream-one&security=reality&pbk=PubKey123&sid=ab12cd&spx=%2F&fp=firefox&sni=xh.example.com&extra=${encodeURIComponent(JSON.stringify({ xmux: { maxConnections: '3', hMaxReusableSecs: '1140-1260' } }))}#VLESS-XHTTP`,
    hash: '',
  },
  {
    protocol: 'trojan',
    url: 'trojan://tr%40pass%3A123@trojan.example.com:443?type=ws&path=%2Ftr&host=tr.cdn.example.com&sni=trojan.example.com&fp=safari&allowInsecure=1#Trojan-WS',
    hash: '',
  },
  {
    protocol: 'hysteria',
    url: 'hysteria://hy1pass@hy1.example.com:443?protocol=udp&sni=hy1.example.com&up=50&down=100&insecure=1#HY1',
    hash: '',
  },
  {
    protocol: 'hysteria2',
    url: 'hysteria2://hy2pass@hy2.example.com:443?sni=hy2.example.com&obfs=salamander&obfs-password=salpass&ports=20000-30000&up=100&down=500&pinSHA256=deadbeef&insecure=1#HY2',
    hash: '',
  },
  {
    protocol: 'tuic',
    url: 'tuic://33333333-3333-4333-8333-333333333333:p%40ss%3Aword@tuic.example.com:443?sni=tuic.example.com&alpn=h3&congestion_control=bbr&udp_relay_mode=native&zero_rtt_handshake=1&heartbeat=10s#TUIC-V5',
    hash: '',
  },
  {
    protocol: 'anytls',
    url: 'anytls://anypass@anytls.example.com:443?sni=anytls.example.com&alpn=h2,http/1.1&fp=chrome&pinnedPeerCertSha256=cafebabe&insecure=1#AnyTLS',
    hash: '',
  },
  {
    protocol: 'snell',
    url: 'snell://snellpsk@snell.example.com:6160?version=4&reuse=true&tfo=true&obfs=tls&obfs-host=icloud.com&ecn=true#Snell-V4',
    hash: '',
  },
  {
    protocol: 'socks5',
    url: 'socks5://suser:spass@socks.example.com:1080?tls=1&sni=socks.example.com&allowInsecure=1#SOCKS5-TLS',
    hash: '',
  },
  {
    protocol: 'http',
    url: 'http://huser:hpass@http.example.com:8080#HTTP-Node',
    hash: '',
  },
  {
    protocol: 'https',
    url: 'https://hsuser:hspass@https.example.com:8443?sni=https.example.com&allowInsecure=1#HTTPS-Node',
    hash: '',
  },
  {
    protocol: 'wireguard',
    url: 'wireguard://privKey123%3D@wg.example.com:51820?publickey=pubKey456%3D&address=172.16.0.2%2F24%2Cfd00%3A%3A2%2F64&allowedips=0.0.0.0%2F0%2C%3A%3A%2F0&reserved=1%2C2%2C3&mtu=1280&dns=1.1.1.1%2C2606%3A4700%3A4700%3A%3A1111&keepalive=25&presharedkey=pskVal%3D#WG-Dual',
    hash: '',
  },
  {
    protocol: 'naive+https',
    url: 'naive+https://nuser:npass@naive.example.com:443?padding=true#Naive-HTTPS',
    hash: '',
  },
  {
    protocol: 'naive+quic',
    url: 'naive+quic://nuser:npass@naive.example.com:443?padding=false#Naive-QUIC',
    hash: '',
  },
  {
    protocol: 'naive+http',
    url: 'naive+http://nuser:npass@naive.example.com:8080#Naive-HTTP',
    hash: '',
  },
  {
    protocol: 'mierus',
    url: 'mierus://mieru.example.com:9000?username=muser&password=mpass&transport=TCP&udp=true&mtu=1400#Mieru-Node',
    hash: '',
  },
];

describe('NodeIR full-pipeline architecture & stress tests', () => {
  it('covers all 18 NODE_IR_PROTOCOLS in direct NodeIR -> URI -> NodeIR lossless round-trips', () => {
    const testedProtocols = new Set(ALL_18_PROTOCOL_SAMPLES.map((s) => s.protocol));
    for (const proto of NODE_IR_PROTOCOLS) {
      expect(testedProtocols.has(proto), `missing protocol sample: ${proto}`).toBe(true);
    }

    for (const sample of ALL_18_PROTOCOL_SAMPLES) {
      const fullUrl = `${sample.url}${sample.hash}`;
      const ir1 = parseUrlToNodeIR(fullUrl);
      expect(ir1, `parseUrlToNodeIR failed for ${sample.protocol}`).not.toBeNull();
      expect(ir1.protocol).toBe(sample.protocol);

      const serialized = nodeIRToUrl(ir1);
      expect(serialized, `nodeIRToUrl failed for ${sample.protocol}`).toBeTruthy();

      const ir2 = parseUrlToNodeIR(serialized);
      expect(ir2, `re-parse failed for ${sample.protocol}`).not.toBeNull();
      expect(ir2.protocol).toBe(ir1.protocol);
      expect(ir2.server).toBe(ir1.server);
      expect(ir2.port).toBe(ir1.port);
      expect(ir2.name).toBe(ir1.name);

      if (sample.protocol === 'wireguard') {
        expect(ir1.protocolParams.addresses).toEqual(['172.16.0.2/24', 'fd00::2/64']);
        expect(ir2.protocolParams.addresses).toEqual(['172.16.0.2/24', 'fd00::2/64']);
        expect(ir2.protocolParams.ip).toBe('172.16.0.2');
        expect(ir2.protocolParams.ipv6).toBe('fd00::2');
        expect(ir2.auth.presharedKey).toBe('pskVal=');
      }

      if (sample.protocol === 'vless') {
        expect(ir2.transport.type).toBe('xhttp');
        expect(ir2.transport.xhttpOpts?.mode).toBe('stream-one');
        expect(ir2.transport.xhttpOpts?.['reuse-settings']?.['max-connections']).toBe('3');
      }

      if (sample.protocol === 'vmess') {
        expect(ir2.tls.ech?.queryServerName).toBe('cloudflare-ech.com');
      }
    }
  });

  it('handles WireGuard variants (IPv4-only, IPv6-only, bare IP, bracketed IPv6 CIDR, dual-stack) identically across all 14 client outputs', () => {
    const wgNodes = [
      'wireguard://privV4@8.6.112.175:903?publickey=pubV4&address=172.16.0.2/32&mtu=1280#WG-V4',
      'wireguard://privV6@8.6.112.176:903?publickey=pubV6&address=%5Bfd00%3A%3A2%5D%2F128#WG-V6',
      'wireguard://privBare@8.6.112.177:903?publickey=pubBare&address=10.0.0.5#WG-Bare',
      'wireguard://privDual@8.6.112.178:903?publickey=pubDual&address=172.16.0.9/24,2606:4700:110:abcd::9/128&presharedkey=pskDual&reserved=12,34,56&dns=1.1.1.1,2606:4700:4700::1111#WG-Dual',
    ].join('\n');

    const minimalIni = '[Proxy Group]\n🚀 节点选择 = select, .*\n[Rule]\nMATCH,🚀 节点选择';

    // 1-4. Clash (builtin, proxiesOnly, INI template, lite multi-socks)
    const clashDocs = [
      yaml.load(generateBuiltinClashConfig(wgNodes)),
      yaml.load(generateProxiesOnly(wgNodes)),
      yaml.load(renderClashFromIniTemplate(minimalIni, { nodeList: wgNodes })),
      yaml.load(
        generateBuiltinClashConfig(wgNodes, {
          multiSocks: {
            enabled: true,
            lite: true,
            startPort: 42001,
            listen: '127.0.0.1',
            maxPorts: 50,
            username: '',
            password: '',
            explicitByQuery: true,
          },
        }),
      ),
    ];
    for (const doc of clashDocs) {
      expect(doc.proxies).toHaveLength(4);
      doc.proxies.forEach((p, idx) => assertValidMihomoProxy(p, `clashDoc[${idx}]`));
      const v6 = doc.proxies.find((p) => p.name.includes('WG-V6'));
      expect(v6.ip).toBeUndefined();
      expect(v6.ipv6).toBe('fd00::2');
      const dual = doc.proxies.find((p) => p.name.includes('WG-Dual'));
      expect(dual.ip).toBe('172.16.0.9');
      expect(dual.ipv6).toBe('2606:4700:110:abcd::9');
      expect(dual['pre-shared-key']).toBe('pskDual');
    }

    // 5-6. Sing-Box (builtin & INI template — WireGuard exported as top-level endpoints for 1.13+)
    for (const sbJson of [
      generateBuiltinSingboxConfig(wgNodes),
      renderSingboxFromIniTemplate(minimalIni, { nodeList: wgNodes }),
    ]) {
      const sb = JSON.parse(sbJson);
      expect(sb.outbounds.filter((o) => o.type === 'wireguard')).toEqual([]);
      const wgs = (sb.endpoints || []).filter((e) => e.type === 'wireguard');
      expect(wgs).toHaveLength(4);
      expect(wgs.find((e) => e.tag.includes('WG-V4')).address).toEqual(['172.16.0.2/32']);
      expect(wgs.find((e) => e.tag.includes('WG-V6')).address).toEqual(['fd00::2/128']);
      expect(wgs.find((e) => e.tag.includes('WG-Bare')).address).toEqual(['10.0.0.5/32']);
      const dual = wgs.find((e) => e.tag.includes('WG-Dual'));
      expect(dual.address).toEqual(['172.16.0.9/24', '2606:4700:110:abcd::9/128']);
      expect(dual.peers[0]).toMatchObject({
        address: '8.6.112.178',
        port: 903,
        public_key: 'pubDual',
        pre_shared_key: 'pskDual',
        allowed_ips: ['0.0.0.0/0', '::/0'],
        reserved: [12, 34, 56],
      });
    }

    // 7-8. Surge (builtin & INI template)
    const surgeBuiltin = generateBuiltinSurgeConfig(wgNodes);
    const surgeIni = renderSurgeFromIniTemplate(minimalIni, { nodeList: wgNodes });
    for (const surge of [surgeBuiltin, surgeIni]) {
      expect(surge).toContain('self-ip = 172.16.0.2');
      expect(surge).toContain('self-ip-v6 = fd00::2');
      expect(surge).toContain('preshared-key = pskDual');
      expect(surge).toContain('client-id = 12/34/56');
      expect(surge).not.toContain('self-ip = 172.16.0.2/32');
    }

    // 9-10. Loon (builtin & INI template)
    const loonBuiltin = generateBuiltinLoonConfig(wgNodes);
    const loonIni = renderLoonFromIniTemplate(minimalIni, { nodeList: wgNodes });
    expect(loonBuiltin).toContain('self-ip=172.16.0.2');
    expect(loonBuiltin).toContain('client-id=12/34/56');
    expect(loonIni).toContain('interface-ip=172.16.0.2');
    expect(loonIni).toContain('interface-ipV6=fd00::2');
    expect(loonIni).toContain('preshared-key="pskDual"');
    expect(loonIni).toContain('reserved=[12,34,56]');

    // 11-12. Shadowrocket (builtin & INI template)
    const srBuiltin = generateBuiltinShadowrocketConfig(wgNodes);
    const srIni = renderShadowrocketFromTemplateModel(buildOptimizedIniTemplateModel(minimalIni, { nodeList: wgNodes }));
    for (const sr of [srBuiltin, srIni]) {
      expect(sr).toContain('self-ip = 172.16.0.2');
      expect(sr).toContain('self-ip-v6 = fd00::2');
      expect(sr).toContain('preshared-key = pskDual');
    }

    // 13-14. Egern (builtin & INI template) & QuanX (builtin & INI template)
    const egBuiltin = yaml.load(generateBuiltinEgernConfig(wgNodes));
    const egIni = yaml.load(renderEgernFromTemplateModel(buildOptimizedIniTemplateModel(minimalIni, { nodeList: wgNodes })));
    for (const eg of [egBuiltin, egIni]) {
      expect(eg.proxies).toHaveLength(4);
      const dual = eg.proxies.find((p) => p.wireguard?.name?.includes('WG-Dual'));
      expect(dual.wireguard.ip).toBe('172.16.0.9');
      expect(dual.wireguard.ipv6).toBe('2606:4700:110:abcd::9');
    }

    expect(() => generateBuiltinQuanxConfig(wgNodes)).not.toThrow();
    expect(() => renderQuanxFromIniTemplate(minimalIni, { nodeList: wgNodes })).not.toThrow();
  });

  it('survives dirty real-world mixed subscription (mibei-style XHTTP reuse-settings, fp=unsafe, ECH+fp, duplicate WG, trailing-dot SNI, virtual info & localhost filtering)', async () => {
    const dirtySubscription = [
      // 虚拟流量提示节点（应保留用于客户端订阅列表显示，但 multi-socks 必须剥离）
      'trojan://00000000-0000-0000-0000-000000000000@127.0.0.1:443#流量剩余：100GB',
      // 真实本机死环节点（必须被过滤）
      'vless://11111111-1111-4111-8111-111111111111@127.0.0.1:1080#FakeLocal',
      'trojan://pass@localhost:443#FakeLocalhost',
      // 多个重名 WireGuard 节点（模拟 mibei 巴西 / 美国多节点）
      'wireguard://2PdIoQgtmQ11bJCJey7%2BEcIw05fiNwSz8Z60DcXw%2FXc%3D@8.6.112.175:903?publickey=bmXOC%2BF1FxEMF9dyiK2H5%2F1SUtzH0JuVo51h2wPfgyo%3D&address=172.16.0.2/32&mtu=1280#🇧🇷 巴西(mibei77.com)',
      'wireguard://mNL2pg8LMMi2bIjoSR0fRSL6QO1BMvfsr8%2FZog6ZW0c%3D@188.114.97.6:7281?publickey=bmXOC%2BF1FxEMF9dyiK2H5%2F1SUtzH0JuVo51h2wPfgyo%3D&address=172.16.0.2/32&mtu=1420#🇺🇸 US美国(mibei77.com)',
      'wireguard://oIJI1bYivodfQPsjpa8%2FX74YOPBkN9tS50Z0QVVdSFo%3D@188.114.97.168:1018?publickey=bmXOC%2BF1FxEMF9dyiK2H5%2F1SUtzH0JuVo51h2wPfgyo%3D&address=172.16.0.2/32&mtu=1280#🇺🇸 US美国(mibei77.com)',
      // fp=unsafe（mibei 加拿大 / 德国 / 新加坡节点常见）
      'vless://d37a75db-76b6-4db8-b213-0d5b044d138d@172.64.149.88:443?type=ws&path=%2F&host=top-e4s.pages.dev&security=tls&sni=top-e4s.pages.dev&fp=unsafe#🇨🇦 CA加拿大(mibei77.com)',
      // XHTTP + reuse-settings + stream-one
      `vless://7d1a74fd-8a38-4a29-863f-5da53a9e557e@api.ferrin.uk:443?type=xhttp&path=%2Fes&host=7d1a74fd.ferrin.uk&mode=stream-one&security=tls&sni=7d1a74fd.ferrin.uk&fp=chrome&alpn=h2&extra=${encodeURIComponent(JSON.stringify({ xmux: { maxConnections: '3', hMaxReusableSecs: '1140-1260' } }))}#🇳🇱 NL荷兰(mibei77.com)`,
      // ECH + fp=chrome（必须剔除 clash 的 client-fingerprint）
      'vless://30610baf-4645-4c7b-9a22-0d0a0a79eab5@cdn.8211992.xyz:443?type=ws&path=%2Fapi%2Fv1%2F&host=mao.kipfelmao.de5.net&security=tls&sni=mao.kipfelmao.de5.net&fp=chrome&ech=cloudflare-ech.com#🇪🇸 西班牙(mibei77.com)',
      // 末尾带点的 SNI + fp=qq + fp=ios + 无 serviceName 的 gRPC
      'vless://978d2a58-bd01-4b61-b953-dc8e66728460@hw8.iranichergh.com:993?type=ws&path=%2F&security=tls&sni=hw8.iranichergh.com.&fp=chrome&alpn=http%2F1.1#🇮🇷 伊朗(mibei77.com)',
      'vless://4201786b-d99b-4147-a5f0-20d47acddb81@196.196.149.80:443?type=grpc&security=reality&pbk=7efBhLzPwoTtEC1GlukCdiTllobUfa2_XuAKNSLJx30&sid=e7cffac9f8cfb434&sni=b3cd32g.es1.h1clayd.click&fp=firefox#🇪🇸 西班牙(mibei77.com)',
      'vless://13614883-0000-0001-0000-000000000000@136.148.83.70:443?security=tls&sni=aszbk-ru-78dc.my-fade.cloud&fp=qq#🇬🇧 GB英国(mibei77.com)',
      'vless://4859c235-2530-4062-9a0b-ea859cbbf861@172.67.67.89:443?type=ws&path=%2F%3Fed%3D2560&host=1.proxy2.us.ci.&security=tls&sni=1.proxy2.us.ci.&fp=ios&alpn=h3%2Ch2%2Chttp%2F1.1#🇨🇦 CA加拿大(mibei77.com)',
      // Hysteria2 / AnyTLS / Trojan / SS / VMess
      'hysteria2://900c8c92-1979-4c7c-8f2f-63e87d53d8fe@uk-tube-01.stre4m.net:13337?sni=mother-earth.fyi&insecure=1#🇬🇧 GB英国(mibei77.com)',
      'anytls://0324fbc29561@sdf65h46wr.df6h451rh.xin:443?sni=images.ctfassets.net&insecure=1#🇩🇪 DE德国(mibei77.com)',
      'trojan://GanNiNiangJiBai-Gun@190.93.246.83:443?type=ws&path=%2F&sni=ganniniang-hahaha.pages.dev&fp=chrome#🇫🇷 FR法国(mibei77.com)',
      `ss://${b64('aes-256-gcm:ZRpgaBeGxtENIXgvhpkZBKz9GnWRS2dYcx9O+a2iwN4=')}@202.50.253.99:19999#🇮🇹 意大利(mibei77.com)`,
    ].join('\n');

    // 1. Clash 全量 + proxiesOnly + YAML Profile Template + Lite Multi-Socks
    const clashFull = yaml.load(generateBuiltinClashConfig(dirtySubscription, { smartPreset: 'full', isMeta: true }));
    expect(clashFull.proxies.some((p) => p.name.includes('流量剩余'))).toBe(true);
    expect(clashFull.proxies.some((p) => p.name.includes('FakeLocal'))).toBe(false);
    clashFull.proxies.forEach((p, idx) => assertValidMihomoProxy(p, `dirty.clashFull[${idx}]`));

    const caUnsafe = clashFull.proxies.find((p) => p.server === '172.64.149.88');
    expect(caUnsafe['client-fingerprint']).toBeUndefined();

    const echProxy = clashFull.proxies.find((p) => p.server === 'cdn.8211992.xyz');
    expect(echProxy['ech-opts']?.enable).toBe(true);
    expect(echProxy['client-fingerprint']).toBeUndefined();

    const nlXhttp = clashFull.proxies.find((p) => p.server === 'api.ferrin.uk');
    expect(nlXhttp['xhttp-opts']?.['reuse-settings']?.['max-connections']).toBe('3');
    expect(nlXhttp['client-fingerprint']).toBe('chrome');

    // 确保重名 WireGuard 均成功去重且 ip 为 string
    const usWgNames = clashFull.proxies.filter((p) => p.type === 'wireguard').map((p) => p.name);
    expect(new Set(usWgNames).size).toBe(3);

    const proxiesOnlyDoc = yaml.load(generateProxiesOnly(dirtySubscription));
    proxiesOnlyDoc.proxies.forEach((p, idx) => assertValidMihomoProxy(p, `dirty.proxiesOnly[${idx}]`));

    const clashLite = yaml.load(
      generateBuiltinClashConfig(dirtySubscription, {
        multiSocks: {
          enabled: true,
          lite: true,
          startPort: 42001,
          listen: '127.0.0.1',
          maxPorts: 100,
          username: '',
          password: '',
          explicitByQuery: true,
        },
      }),
    );
    clashLite.proxies.forEach((p, idx) => assertValidMihomoProxy(p, `dirty.clashLite[${idx}]`));
    expect(clashLite.listeners.some((l) => l.proxy.includes('流量剩余'))).toBe(false);

    // YAML Profile 模板通过 ProcessorService.renderOutput
    const yamlTemplateResult = await ProcessorService.renderOutput({
      targetFormat: 'clash',
      subName: 'DirtyProfile',
      combinedNodeList: dirtySubscription,
      builtinOptions: { isMeta: true },
      templateSource: { kind: 'custom', value: 'yaml-profile' },
      storageAdapter: {
        get: async (k) =>
          k === 'rule_templates'
            ? [
                {
                  id: 'yaml-profile',
                  content: `
proxy-groups:
  - name: 🚀 节点选择
    type: select
    include-all: true
rules:
  - MATCH,🚀 节点选择
`,
                },
              ]
            : null,
        put: async () => {},
      },
    });
    const yamlTemplateDoc = yaml.load(yamlTemplateResult.content);
    yamlTemplateDoc.proxies.forEach((p, idx) => assertValidMihomoProxy(p, `dirty.yamlTemplate[${idx}]`));

    // 2. Sing-Box 全量与 INI 模板（跳过 xhttp，过滤 fp=unsafe）
    const sbDoc = JSON.parse(generateBuiltinSingboxConfig(dirtySubscription, { smartPreset: 'full' }));
    const sbCaUnsafe = sbDoc.outbounds.find((o) => o.server === '172.64.149.88');
    expect(sbCaUnsafe.tls.utls).toBeUndefined();
    const sbWg = (sbDoc.endpoints || []).filter((e) => e.type === 'wireguard');
    expect(sbDoc.outbounds.filter((o) => o.type === 'wireguard')).toEqual([]);
    expect(sbWg).toHaveLength(3);
    sbWg.forEach((e) => expect(e.address).toEqual(['172.16.0.2/32']));
    expect(sbDoc.outbounds.some((o) => o.server === 'api.ferrin.uk')).toBe(false);

    // 3. 其余全部客户端（Builtin + ACL4SSR INI 模板）零崩溃验证
    const aclTemplate = getBuiltinTemplate('clash_acl4ssr_lite').content;
    for (const targetFormat of ['clash', 'singbox', 'surge', 'loon', 'quanx', 'shadowrocket', 'egern']) {
      const out = await ProcessorService.renderOutput({
        targetFormat,
        subName: 'StressTest',
        combinedNodeList: dirtySubscription,
        builtinOptions: { smartPreset: 'full', isMeta: true, isChinaClient: false },
        templateSource: { kind: 'none', value: '' },
      });
      expect(out.content.length, `${targetFormat} builtin empty`).toBeGreaterThan(50);

      const tplOut = await ProcessorService.renderOutput({
        targetFormat,
        subName: 'StressTestTpl',
        combinedNodeList: dirtySubscription,
        builtinOptions: { smartPreset: 'balanced', isMeta: true, isChinaClient: false },
        templateSource: { kind: 'builtin', value: 'clash_acl4ssr_lite' },
      });
      expect(tplOut.content.length, `${targetFormat} template empty`).toBeGreaterThan(50);
    }
    expect(aclTemplate).toBeTruthy();
  });

  it('re-ingests Mihomo pre-shared-key, bare ip, legacy array ip, and local-address cleanly through clashProxyToNodeIR', () => {
    const mihomoWg = {
      name: 'Mihomo-WG',
      type: 'wireguard',
      server: '1.2.3.4',
      port: 51820,
      'private-key': 'privA',
      'public-key': 'pubA',
      'pre-shared-key': 'pskMihomo',
      ip: '172.16.0.2',
      ipv6: 'fd00::2',
    };
    const ir1 = clashProxyToNodeIR(mihomoWg);
    expect(ir1?.auth?.presharedKey).toBe('pskMihomo');
    expect(ir1?.protocolParams?.addresses).toEqual(['172.16.0.2', 'fd00::2']);
    expect(nodeIRToClashProxy(ir1)).toMatchObject({
      ip: '172.16.0.2',
      ipv6: 'fd00::2',
      'pre-shared-key': 'pskMihomo',
    });

    const legacyArrayWg = {
      name: 'Legacy-Array-WG',
      type: 'wireguard',
      server: '1.2.3.5',
      port: 51820,
      'private-key': 'privB',
      'public-key': 'pubB',
      'preshared-key': 'pskLegacy',
      ip: ['10.10.0.2/24', '2606:4700::2/128'],
    };
    const ir2 = clashProxyToNodeIR(legacyArrayWg);
    expect(ir2?.protocolParams?.addresses).toEqual(['10.10.0.2/24', '2606:4700::2/128']);
    expect(nodeIRToClashProxy(ir2)).toMatchObject({
      ip: '10.10.0.2',
      ipv6: '2606:4700::2',
      'pre-shared-key': 'pskLegacy',
    });
    expect(nodeIRToClashProxy(ir2)['preshared-key']).toBeUndefined();

    // 验证 parseTextToNodeIRs 对 Clash YAML 的完整 ingest -> export
    const clashText = yaml.dump({ proxies: [mihomoWg, legacyArrayWg] });
    const parsedFromYaml = parseTextToNodeIRs(clashText, { addFlagEmoji: false });
    expect(parsedFromYaml).toHaveLength(2);
    expect(nodeIRsToUrls(parsedFromYaml)).toHaveLength(2);
    expect(parseUrlsToNodeIRs(nodeIRsToUrls(parsedFromYaml))).toHaveLength(2);
  });
});
