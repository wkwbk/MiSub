import { describe, expect, it, vi } from 'vitest';
import * as yaml from 'js-yaml';
import {
  generateBuiltinClashConfig,
  generateProxiesOnly,
} from '../../functions/modules/subscription/adapters/generators/builtin-clash-generator.js';
import { parseNodeList } from '@misub/core/node/node-parser.js';
import { fetchSubscriptionNodes } from '../../functions/modules/subscription/security/node-fetcher.js';
import { convertClashProxyToUrl } from '@misub/core/protocols/clash-to-url.js';
import { urlToClashProxy } from '@misub/core/protocols/url-to-clash.js';
import { parseMierusUrlToNodeIR } from '@misub/core/ir/url-parsers/modern.js';
import { parseUrlToNodeIRRaw } from '@misub/core/ir/url-parsers/index.js';
import { parseNodeInfo } from '@misub/core/node/geo-utils.js';
import { extractHostAndPort } from '@/lib/utils.js';

const MIHOMO_MIERU_YAML = `proxies:
  - name: Mieru 文档节点
    type: mieru
    server: mieru.example.com
    port: 443
    username: '[REDACTED]'
    password: '[REDACTED]'
    transport: TCP
    udp: true
    multiplexing: true
    handshake-mode: standard
    mtu: 1400
    profile: default
`;

describe('Mihomo mieru YAML 导入', () => {
  it('parseNodeList converts Mihomo mieru proxies to the internal mierus URL', () => {
    const nodes = parseNodeList(MIHOMO_MIERU_YAML);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].url).toMatch(/^mierus:\/\//);
    expect(urlToClashProxy(nodes[0].url)).toMatchObject({
      type: 'mieru',
      name: 'Mieru 文档节点',
      server: 'mieru.example.com',
      port: 443,
      username: '[REDACTED]',
      password: '[REDACTED]',
      transport: 'TCP',
      udp: true,
      multiplexing: true,
      'handshake-mode': 'standard',
      mtu: 1400,
      profile: 'default',
    });
  });

  it('round-trips Mieru fields and safely encodes reserved URL characters', () => {
    const proxy = {
      name: 'Mieru 节点 #1',
      type: 'mieru',
      server: 'mieru.example.com',
      port: 443,
      username: '[REDACTED]',
      password: '[REDACTED]&+/#',
      transport: 'TCP',
      udp: true,
      multiplexing: true,
      'handshake-mode': 'standard',
      mtu: 1400,
      profile: 'default',
    };
    const url = convertClashProxyToUrl(proxy);
    expect(url).toMatch(/^mierus:\/\//);
    expect(urlToClashProxy(url)).toMatchObject(proxy);
    expect(parseNodeList(url)).toHaveLength(1);
  });

  it('fetchSubscriptionNodes returns the Mieru URL from subscription YAML', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(MIHOMO_MIERU_YAML)));
    try {
      const result = await fetchSubscriptionNodes('https://sub.example.test', 'test', 'test');
      expect(result.nodes).toHaveLength(1);
      expect(result.nodes[0].url).toMatch(/^mierus:\/\//);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('generateProxiesOnly sends Mieru through the URL pipeline into YAML', () => {
    const nodeUrl = parseNodeList(MIHOMO_MIERU_YAML)[0].url;
    const output = yaml.load(generateProxiesOnly(nodeUrl));
    expect(output.proxies[0]).toMatchObject({
      type: 'mieru',
      server: 'mieru.example.com',
      port: 443,
      username: '[REDACTED]',
      password: '[REDACTED]',
      transport: 'TCP',
      udp: true,
      multiplexing: true,
      'handshake-mode': 'standard',
      mtu: 1400,
      profile: 'default',
    });
  });

  it('应将 mierus URL 经 Clash 订阅生成器输出为 Mihomo 节点', () => {
    const nodeUrl = parseNodeList(MIHOMO_MIERU_YAML)[0].url;
    const output = yaml.load(generateBuiltinClashConfig(nodeUrl));
    expect(output.proxies[0]).toMatchObject({
      name: expect.stringContaining('Mieru 文档节点'),
      server: 'mieru.example.com',
      port: 443,
      username: '[REDACTED]',
      password: '[REDACTED]',
      transport: 'TCP',
      udp: true,
      multiplexing: true,
      'handshake-mode': 'standard',
      mtu: 1400,
      profile: 'default',
    });
  });

  it('应将 mierus URL 经 Clash 订阅生成器输出为 Mihomo 节点', () => {
    const nodeUrl = parseNodeList(MIHOMO_MIERU_YAML)[0].url;
    const output = yaml.load(generateBuiltinClashConfig(nodeUrl));
    expect(output.proxies[0]).toMatchObject({
      name: expect.stringContaining('Mieru 文档节点'),
      server: 'mieru.example.com',
      port: 443,
      username: '[REDACTED]',
      password: '[REDACTED]',
      transport: 'TCP',
      udp: true,
      multiplexing: true,
      'handshake-mode': 'standard',
      mtu: 1400,
      profile: 'default',
    });
  });

  it('parses standard Ou-Mieru mierus:// URI with user:pass@host?port=&protocol=&multiplexing=#remark and round-trips to Clash YAML', () => {
    const uri =
      'mierus://alice:p%40ss%3A123@host.example.com?port=19488&protocol=TCP&multiplexing=MULTIPLEXING_OFF#Mieru-HK';
    const ir = parseMierusUrlToNodeIR(uri);
    expect(ir).toMatchObject({
      name: 'Mieru-HK',
      protocol: 'mierus',
      server: 'host.example.com',
      port: 19488,
      auth: {
        username: 'alice',
        password: 'p@ss:123',
      },
      protocolParams: {
        transport: 'TCP',
        multiplexing: 'MULTIPLEXING_OFF',
      },
    });

    const clashProxy = urlToClashProxy(uri);
    expect(clashProxy).toMatchObject({
      type: 'mieru',
      name: 'Mieru-HK',
      server: 'host.example.com',
      port: 19488,
      username: 'alice',
      password: 'p@ss:123',
      transport: 'TCP',
      multiplexing: 'MULTIPLEXING_OFF',
    });

    const yamlOutput = yaml.load(generateBuiltinClashConfig(uri));
    expect(yamlOutput.proxies[0]).toMatchObject({
      type: 'mieru',
      server: 'host.example.com',
      port: 19488,
      username: 'alice',
      password: 'p@ss:123',
      transport: 'TCP',
      multiplexing: 'MULTIPLEXING_OFF',
    });
  });

  it('supports IPv6 query port, rejects missing port without defaulting to 443, and parses host/port in parseNodeInfo', () => {
    const ipv6Ir = parseMierusUrlToNodeIR('mierus://u:p@[2001:db8::1]?port=19488&protocol=UDP#v6');
    expect(ipv6Ir).toMatchObject({
      name: 'v6',
      protocol: 'mierus',
      server: '2001:db8::1',
      port: 19488,
      auth: { username: 'u', password: 'p' },
      protocolParams: { transport: 'UDP' },
    });

    expect(parseMierusUrlToNodeIR('mierus://u:p@host.example.com?protocol=TCP#no-port')).toBeNull();

    const parsedInfo = parseNodeInfo('mierus://user:pass@host.example.com?port=19488&protocol=TCP#Mieru-HK');
    expect(parsedInfo).toMatchObject({
      protocol: 'mierus',
      server: 'host.example.com',
      port: '19488',
      name: 'Mieru-HK',
    });
  });

  it('supports mieru://, wg://, hy://, socks:// in parseUrlToNodeIRRaw and extracts Mieru ?port= via extractHostAndPort', () => {
    const legacyMieru = 'mieru://user:pass@legacy-mieru.example.com?port=19488&protocol=TCP#Legacy-Mieru';
    expect(parseUrlToNodeIRRaw(legacyMieru)).toMatchObject({
      protocol: 'mierus',
      server: 'legacy-mieru.example.com',
      port: 19488,
      name: 'Legacy-Mieru',
    });
    expect(parseNodeInfo(legacyMieru)).toMatchObject({
      protocol: 'mieru',
      server: 'legacy-mieru.example.com',
      port: '19488',
    });
    expect(extractHostAndPort('mierus://user:pass@host.example.com?port=19488&protocol=TCP#Mieru-HK')).toEqual({
      host: 'host.example.com',
      port: '19488',
    });

    expect(parseUrlToNodeIRRaw('wg://privkey@wg.example.com:51820?publickey=pub#WG')).toMatchObject({
      protocol: 'wireguard',
      server: 'wg.example.com',
      port: 51820,
    });
    expect(parseUrlToNodeIRRaw('hy://auth@hy.example.com:443#HY')).toMatchObject({
      protocol: 'hysteria',
      server: 'hy.example.com',
      port: 443,
    });
    expect(parseUrlToNodeIRRaw('socks://user:pass@socks.example.com:1080#SOCKS')).toMatchObject({
      protocol: 'socks5',
      server: 'socks.example.com',
      port: 1080,
    });
  });
});
