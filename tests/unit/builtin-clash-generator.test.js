import { describe, expect, it } from 'vitest';
import * as yaml from 'js-yaml';
import {
  generateBuiltinClashConfig,
  generateProxiesOnly,
} from '../../functions/modules/subscription/adapters/generators/builtin-clash-generator.js';

describe('Clash 内置生成器', () => {
  it('应将无认证 HTTP URL 转换为 Clash HTTP 代理', () => {
    const parsed = yaml.load(generateProxiesOnly('http://192.0.2.10:9002#no-auth'));

    expect(parsed.proxies).toHaveLength(1);
    expect(parsed.proxies[0]).toMatchObject({
      name: expect.stringContaining('no-auth'),
      type: 'http',
      server: '192.0.2.10',
      port: 9002,
      username: '',
      password: '',
      udp: false,
    });
  });

  it('应清理节点列表中的控制字符', () => {
    const nodeWithControl = 'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@1.2.3.4:8388#Test\x00SS';
    const result = generateBuiltinClashConfig(nodeWithControl);
    expect(result).toContain('TestSS');
  });

  it('proxies-only 也应清理控制字符', () => {
    const nodeWithControl = 'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@1.2.3.4:8388#Test\x00SS';
    const result = generateProxiesOnly(nodeWithControl);
    expect(result).toContain('TestSS');
  });

  it('应使用安全 DNS 默认值并过滤本机伪节点', () => {
    const result = generateBuiltinClashConfig(
      ['trojan://fake@127.0.0.1:443#伪节点', 'trojan://real@example.com:443#真实节点'].join('\n'),
    );
    const parsed = yaml.load(result);

    expect(parsed.proxies.map((proxy) => proxy.server)).toEqual(['example.com']);
    expect(parsed['allow-lan']).toBe(false);
    expect(parsed['bind-address']).toBe('127.0.0.1');
    expect(parsed['external-controller']).toBe('127.0.0.1:9090');
    expect(parsed.dns.ipv6).toBe(false);
    expect(parsed.dns['enhanced-mode']).toBe('fake-ip');
    expect(parsed.dns['respect-rules']).toBe(true);
    expect(parsed.dns.nameserver).toContain('https://8.8.8.8/dns-query#🌐 DNS 出口');
    expect(parsed.sniffer?.enable).toBe(true);
    expect(parsed.dns['default-nameserver']).toEqual(['223.5.5.5', '119.29.29.29']);
    expect(parsed.dns['cache-algorithm']).toBe('arc');
    expect(parsed.dns['nameserver-policy']['geosite:cn']).toEqual([
      'https://223.5.5.5/dns-query',
      'https://120.53.53.53/dns-query',
    ]);
    expect(parsed.dns.fallback).toBeUndefined();
  });
  it('should render SS v2ray-plugin mux as a boolean for Clash compatibility', () => {
    const node =
      'ss://MjAyMi1ibGFrZTMtYWVzLTI1Ni1nY206TldSak1UVmxNVFZtTWpnMU5HRTVaRGsxT1dJd1pUUm1ZbVJrTnpkaU5qTT0@cf.090227.xyz:8080?plugin=v2ray-plugin%3Bmode%3Dwebsocket%3Bhost%3Dss.2227tsj.workers.dev%3Bpath%3D%2F%3Fenc%5C%3D2022-blake3-aes-256-gcm%3Bmux%3D0#2022-blake3-aes-256-gcm';
    const result = generateProxiesOnly(node);

    expect(result).toContain('plugin: v2ray-plugin');
    expect(result).toContain('mode: websocket');
    expect(result).toContain('path: /?enc=2022-blake3-aes-256-gcm');
    expect(result).toContain('mux: false');
    expect(result).not.toContain('mux: "0"');
    expect(result).not.toContain("mux: '0'");
  });

  it('应生成可被 YAML 解析的 WireGuard 配置', () => {
    const node = 'wireguard://privatekey@1.2.3.8:51820?publickey=peerpub&reserved=1,2,3&address=172.16.0.2/32#WG-01';

    const result = generateBuiltinClashConfig(node);
    const parsed = yaml.load(result);
    const proxiesOnly = yaml.load(generateProxiesOnly(node));

    for (const doc of [parsed, proxiesOnly]) {
      expect(doc.proxies[0].type).toBe('wireguard');
      expect(doc.proxies[0]['remote-dns-resolve']).toBe(true);
      expect(typeof doc.proxies[0].ip).toBe('string');
      expect(doc.proxies[0].ip).toBe('172.16.0.2');
    }
  });

  it('应将双栈与 IPv6-only WireGuard 规范化为 Mihomo 兼容的 string ip/ipv6 与 pre-shared-key', () => {
    const dualStack =
      'wireguard://priv1@1.2.3.4:51820?publickey=pub1&address=172.16.0.2/32,2606:4700:110:abcd::2/128&presharedkey=psk123#WG-Dual';
    const ipv6Only = 'wireguard://priv2@1.2.3.5:51820?publickey=pub2&address=[fd00::2]/128#WG-V6';

    const parsed = yaml.load(generateBuiltinClashConfig([dualStack, ipv6Only].join('\n')));
    const dual = parsed.proxies.find((p) => p.name.includes('WG-Dual'));
    const v6 = parsed.proxies.find((p) => p.name.includes('WG-V6'));

    expect(dual.ip).toBe('172.16.0.2');
    expect(dual.ipv6).toBe('2606:4700:110:abcd::2');
    expect(dual['pre-shared-key']).toBe('psk123');
    expect(dual['preshared-key']).toBeUndefined();

    expect(v6.ip).toBeUndefined();
    expect(v6.ipv6).toBe('fd00::2');
  });

  it('应剔除无效的 client-fingerprint（如 unsafe）并保留合法指纹', () => {
    const unsafeFp =
      'vless://11111111-1111-1111-1111-111111111111@1.2.3.4:443?security=tls&fp=unsafe&sni=example.com#UnsafeFP';
    const validFp =
      'vless://22222222-2222-2222-2222-222222222222@1.2.3.5:443?security=tls&fp=firefox&sni=example.com#ValidFP';

    const parsed = yaml.load(generateBuiltinClashConfig([unsafeFp, validFp].join('\n')));
    const proxiesOnly = yaml.load(generateProxiesOnly([unsafeFp, validFp].join('\n')));

    for (const doc of [parsed, proxiesOnly]) {
      const unsafeProxy = doc.proxies.find((p) => p.name.includes('UnsafeFP'));
      const validProxy = doc.proxies.find((p) => p.name.includes('ValidFP'));
      expect(unsafeProxy['client-fingerprint']).toBeUndefined();
      expect(validProxy['client-fingerprint']).toBe('firefox');
    }
  });

  it('不应在 Clash 输出中泄露内部 metadata 字段', () => {
    const node = 'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@1.2.3.4:8388#HK-Test';

    const fullConfig = yaml.load(generateBuiltinClashConfig(node));
    const proxiesOnly = yaml.load(generateProxiesOnly(node));

    expect(fullConfig.proxies[0]).not.toHaveProperty('metadata');
    expect(proxiesOnly.proxies[0]).not.toHaveProperty('metadata');
  });

  it('应将 TUIC URL 的 congestion_control 转为 Clash/Mihomo 兼容字段', () => {
    const node =
      'tuic://uuid-tuic:pass-tuic@tuic.example.com:443?sni=tuic.example.com&congestion_control=bbr&udp_relay_mode=native&alpn=h3&allow_insecure=1#TUICNode';

    const fullConfig = yaml.load(generateBuiltinClashConfig(node));
    const proxiesOnly = yaml.load(generateProxiesOnly(node));

    for (const parsed of [fullConfig, proxiesOnly]) {
      expect(parsed.proxies[0].type).toBe('tuic');
      expect(parsed.proxies[0]['congestion-controller']).toBe('bbr');
      expect(parsed.proxies[0]).not.toHaveProperty('congestion-control');
      expect(parsed.proxies[0]['udp-relay-mode']).toBe('native');
    }
  });

  it('应保留 TUIC URL 中包含特殊字符的密码且不污染 server', () => {
    const node =
      'tuic://11111111-1111-1111-1111-111111111111:p%40ss%3Aword@tuic.example.com:443?sni=tuic.example.com&alpn=h3#TUICNode';

    const fullConfig = yaml.load(generateBuiltinClashConfig(node));
    const proxy = fullConfig.proxies[0];

    expect(proxy.type).toBe('tuic');
    expect(proxy.server).toBe('tuic.example.com');
    expect(proxy.uuid).toBe('11111111-1111-1111-1111-111111111111');
    expect(proxy.password).toBe('p@ss:word');
    expect(proxy.alpn).toEqual(['h3']);
  });

  it('应将用户自定义地区覆盖规则应用到内置策略组', () => {
    const nodes = [
      'trojan://password@1.2.3.4:443#机场A 新加坡 原生',
      'trojan://password@1.2.3.5:443#机场A US-West',
    ].join('\n');

    const fullConfig = yaml.load(
      generateBuiltinClashConfig(nodes, {
        regionOverrides: [{ pattern: '新加坡 原生', region: '美国' }],
      }),
    );
    const usGroup = fullConfig['proxy-groups'].find((group) => group.name === '🇺🇸 美国节点');
    const sgGroup = fullConfig['proxy-groups'].find((group) => group.name === '🇸🇬 狮城节点');

    expect(usGroup.proxies).toContain('🇸🇬 机场A 新加坡 原生');
    expect(usGroup.proxies).toContain('🇺🇸 机场A US-West');
    expect(sgGroup).toBeUndefined();
  });

  it('应为主要 AI 服务生成独立的代理组且不允许 DIRECT', () => {
    const parsed = yaml.load(
      generateBuiltinClashConfig('trojan://password@example.com:443#US-01', { smartPreset: 'balanced' }),
    );

    const aiGroup = parsed['proxy-groups'].find((item) => item.name === '💬 AI 服务');
    expect(aiGroup, '💬 AI 服务 should exist').toBeTruthy();
    expect(aiGroup.proxies).not.toContain('DIRECT');
    expect(parsed.rules).toContain('DOMAIN-SUFFIX,claude.ai,💬 AI 服务');
    expect(parsed.rules).toContain('DOMAIN-SUFFIX,grok.com,💬 AI 服务');
  });

  it('hysteria2 节点应同时输出 auth 与 password 字段以兼容 Stash', () => {
    const result = generateBuiltinClashConfig('hysteria2://pass123@1.2.3.4:443?sni=1.2.3.4#HY2Node', {
      userAgent: 'Stash/2.5.3',
    });
    const parsed = yaml.load(result);
    const hy2 = parsed.proxies.find((proxy) => proxy.type === 'hysteria2');

    expect(hy2.password).toBe('pass123');
    expect(hy2.auth).toBe('pass123');
  });

  it('Stash UA 请求时应输出 #SUBSCRIBED 首行以启用自动更新', () => {
    const result = generateBuiltinClashConfig('ss://YWVzLTEyOC1nY206cGFzcw==@1.2.3.4:8388#Test', {
      userAgent: 'Stash/2.5.3',
      managedConfigUrl: 'https://sub.example.com/api/sub?token=abc',
    });

    expect(result.startsWith('#SUBSCRIBED https://sub.example.com/api/sub?token=abc\n')).toBe(true);
  });

  it('普通 Clash UA 不应输出 #SUBSCRIBED 首行', () => {
    const result = generateBuiltinClashConfig('ss://YWVzLTEyOC1nY206cGFzcw==@1.2.3.4:8388#Test', {
      userAgent: 'ClashforWindows/0.20.39',
      managedConfigUrl: 'https://sub.example.com/api/sub?token=abc',
    });

    expect(result.startsWith('#SUBSCRIBED')).toBe(false);
  });
});
