import { describe, expect, it } from 'vitest';
import { generateBuiltinSingboxConfig } from '../../functions/modules/subscription/adapters/generators/builtin-singbox-generator.js';
import { renderSingboxFromTemplateModel } from '../../functions/modules/subscription/templates/renderers/render-singbox.js';
import { determineTargetFormat } from '../../functions/modules/subscription/core/user-agent-utils.js';

const SS2022_V2RAY_PLUGIN_NODE =
  'ss://MjAyMi1ibGFrZTMtYWVzLTI1Ni1nY206TldSak1UVmxNVFZtTWpnMU5HRTVaRGsxT1dJd1pUUm1ZbVJrTnpkaU5qTT0@cf.090227.xyz:8080?plugin=v2ray-plugin%3Bmode%3Dwebsocket%3Bhost%3Dss.2227tsj.workers.dev%3Bpath%3D%2F%3Fenc%5C%3D2022-blake3-aes-256-gcm%3Bmux%3D0#2022-blake3-aes-256-gcm';

describe('Built-in Sing-box generator', () => {
  it('should generate a JSON config with outbounds', () => {
    const result = generateBuiltinSingboxConfig(
      ['trojan://password@1.2.3.4:443#TestNode', 'trojan://password@1.2.3.5:443#JPNode'].join('\n'),
      { smartPreset: 'full' },
    );
    const parsed = JSON.parse(result);

    expect(Array.isArray(parsed.outbounds)).toBe(true);
    expect(parsed.outbounds.some((outbound) => outbound.tag.endsWith('TestNode'))).toBe(true);
    expect(parsed.outbounds.some((outbound) => outbound.tag.includes('节点选择'))).toBe(true);
    expect(parsed.outbounds.some((outbound) => outbound.type === 'block' || outbound.tag === 'REJECT')).toBe(false);
    expect(
      parsed.outbounds.some(
        (outbound) => Array.isArray(outbound.outbounds) && outbound.outbounds.includes('REJECT'),
      ),
    ).toBe(false);
    expect(parsed.route.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule_set: expect.arrayContaining(['geosite-category-ads-all']),
          action: 'reject',
        }),
      ]),
    );
    expect(parsed.outbounds.some((outbound) => outbound.tag.includes('苹果服务'))).toBe(true);
    expect(parsed.outbounds.some((outbound) => outbound.tag.includes('日本') && outbound.type === 'urltest')).toBe(
      true,
    );
    const finalGroup = parsed.outbounds.find((outbound) => outbound.tag === '🐟 漏网之鱼');
    expect(finalGroup?.type).toBe('selector');
    expect(finalGroup?.default).toBe('🚀 节点选择');
    expect(parsed.route.final).toBe('🐟 漏网之鱼');
  });

  it('should include a tun inbound for sing-box Android client deployment', () => {
    const result = generateBuiltinSingboxConfig('trojan://password@1.2.3.4:443#AndroidNode');
    const parsed = JSON.parse(result);

    expect(parsed.inbounds).toEqual([
      expect.objectContaining({
        type: 'tun',
        tag: 'tun-in',
        auto_route: true,
        strict_route: true,
        stack: 'mixed',
      }),
    ]);
    expect(parsed.inbounds[0].address).toEqual(expect.arrayContaining(['172.19.0.1/30']));
    expect(parsed.route.auto_detect_interface).toBe(true);
    expect(parsed.route.default_domain_resolver).toBe('dns-cn-1');
    expect(parsed.dns.rules).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: 'route', server: 'dns-cn-1' })]),
    );
    expect(parsed.dns.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule_set: ['geosite-cn'],
          action: 'route',
          server: 'dns-cn-1',
        }),
      ]),
    );
    expect(parsed.route.rule_set).toEqual(
      expect.arrayContaining([expect.objectContaining({ tag: 'geosite-cn', type: 'remote', format: 'binary' })]),
    );
    expect(parsed.outbounds.find((outbound) => outbound.tag === '🌐 DNS 出口')?.outbounds).not.toContain('DIRECT');
  });

  it('should enable TLS for https and skip unsupported socks5-tls instead of emitting invalid socks.tls', () => {
    const result = generateBuiltinSingboxConfig(
      [
        'https://user:***@1.2.3.4:443#HttpsNode',
        'https://user:pass@9.8.7.6:443?allowInsecure=1#TlsHttpNode',
        'socks5://user:pass@5.6.7.8:1080#PlainSocks',
        'socks5://user:pass@5.6.7.8:1081?tls=1#TlsSocks',
      ].join('\n'),
    );
    const parsed = JSON.parse(result);
    const httpsNode = parsed.outbounds.find((outbound) => outbound.tag.endsWith('HttpsNode'));
    const plainSocks = parsed.outbounds.find((outbound) => outbound.tag.endsWith('PlainSocks'));
    const tlsSocks = parsed.outbounds.find((outbound) => outbound.tag.endsWith('TlsSocks'));
    const tlsHttpNode = parsed.outbounds.find((outbound) => outbound.tag.endsWith('TlsHttpNode'));

    expect(httpsNode?.tls?.enabled).toBe(true);
    expect(plainSocks?.type).toBe('socks');
    expect(plainSocks?.tls).toBeUndefined();
    expect(tlsSocks).toBeUndefined();
    expect(tlsHttpNode?.tls?.enabled).toBe(true);
    expect(tlsHttpNode?.tls?.insecure).toBe(true);
  });

  it('uses split DNS server objects while preserving Trojan websocket transport', () => {
    const result = generateBuiltinSingboxConfig(
      'trojan://password@1.2.3.4:443?type=ws&path=%2Fws&host=example.com&sni=example.org#TrojanWS',
    );
    const parsed = JSON.parse(result);
    const trojanNode = parsed.outbounds.find((outbound) => outbound.tag.endsWith('TrojanWS'));

    expect(parsed.dns.servers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'https',
          server: '223.5.5.5',
          server_port: 443,
          path: '/dns-query',
        }),
        expect.objectContaining({
          type: 'https',
          server: '8.8.8.8',
          path: '/dns-query',
          detour: '🌐 DNS 出口',
        }),
      ]),
    );
    const cnDnsServers = parsed.dns.servers.filter((s) => s.tag.startsWith('dns-cn'));
    expect(cnDnsServers.length).toBeGreaterThan(0);
    expect(cnDnsServers.every((s) => s.detour === undefined)).toBe(true);
    expect(parsed.dns.servers.every((server) => !Object.hasOwn(server, 'address'))).toBe(true);
    expect(trojanNode?.type).toBe('trojan');
    expect(trojanNode?.tls?.enabled).toBe(true);
    expect(trojanNode?.tls?.server_name).toBe('example.org');
    expect(trojanNode?.transport?.type).toBe('ws');
    expect(trojanNode?.transport?.path).toBe('/ws');
    expect(trojanNode?.transport?.headers?.Host).toBe('example.com');
  });

  it('uses encrypted foreign DNS in both clean and polluted modes', () => {
    for (const dnsMode of ['clean', 'polluted']) {
      const parsed = JSON.parse(
        generateBuiltinSingboxConfig('trojan://password@1.2.3.4:443#Trojan', {
          dnsMode,
        }),
      );
      expect(parsed.dns.servers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'https',
            server: '8.8.8.8',
            path: '/dns-query',
            detour: '🌐 DNS 出口',
          }),
        ]),
      );
      expect(parsed.dns.final).toBe('dns-foreign-1');
      expect(parsed.dns.rules[0].rule_set).toEqual(['geosite-cn']);
    }
  });

  it('sniffs domain from hardcoded-IP connections as the first route rule', () => {
    const parsed = JSON.parse(
      generateBuiltinSingboxConfig('trojan://password@1.2.3.4:443#Trojan', {
        smartPreset: 'balanced',
        enableRelay: true,
      }),
    );

    expect(parsed.route.rules[0]).toEqual({ action: 'sniff' });
    expect(parsed.route.rules[1]).toMatchObject({ outbound: 'DIRECT' });
  });

  it('should map anytls outbound', () => {
    const result = generateBuiltinSingboxConfig(
      'anytls://pass-anytls@anytls.example.com:443/?sni=example.com&allowInsecure=1#AnyTLSNode',
    );
    const parsed = JSON.parse(result);
    const anytlsNode = parsed.outbounds.find((outbound) => outbound.tag.endsWith('AnyTLSNode'));

    expect(anytlsNode?.type).toBe('anytls');
    expect(anytlsNode?.server).toBe('anytls.example.com');
    expect(anytlsNode?.server_port).toBe(443);
    expect(anytlsNode?.password).toBe('pass-anytls');
    expect(anytlsNode?.tls?.enabled).toBe(true);
    expect(anytlsNode?.tls?.server_name).toBe('example.com');
    expect(anytlsNode?.tls?.insecure).toBe(true);
  });

  it('should map SS2022 v2ray-plugin websocket with SIP003 fields instead of an invalid transport', () => {
    const result = generateBuiltinSingboxConfig(SS2022_V2RAY_PLUGIN_NODE);
    const parsed = JSON.parse(result);
    const ssNode = parsed.outbounds.find((outbound) => outbound.type === 'shadowsocks');

    expect(ssNode?.method).toBe('2022-blake3-aes-256-gcm');
    expect(ssNode?.plugin).toBe('v2ray-plugin');
    expect(ssNode?.plugin_opts).toBe('mode=websocket;host=ss.2227tsj.workers.dev;path=/?enc=2022-blake3-aes-256-gcm');
    expect(ssNode?.transport).toBeUndefined();
    expect(ssNode?.tls).toBeUndefined();
  });

  it('omits Clash-only TUIC udp_relay_mode from sing-box output', () => {
    const result = generateBuiltinSingboxConfig(
      'tuic://uuid-tuic:pass-tuic@tuic.example.com:443?sni=tuic.example.com&congestion_control=bbr&udp_relay_mode=quic#TUICNode',
    );
    const parsed = JSON.parse(result);
    const tuicNode = parsed.outbounds.find((outbound) => outbound.tag.endsWith('TUICNode'));

    expect(tuicNode?.type).toBe('tuic');
    expect(tuicNode?.udp_relay_mode).toBeUndefined();
  });

  it('should use rule_set for geoip instead of deprecated geoip field (sing-box 1.12+)', () => {
    const result = generateBuiltinSingboxConfig('trojan://password@1.2.3.4:443#TestNode');
    const parsed = JSON.parse(result);

    // No rule should have a direct geoip field
    const geoipRules = parsed.route.rules.filter((r) => r.geoip !== undefined);
    expect(geoipRules).toHaveLength(0);

    // Should have a geoip-cn rule_set reference instead
    const geoipRuleSet = parsed.route.rules.filter((r) => Array.isArray(r.rule_set) && r.rule_set.includes('geoip-cn'));
    expect(geoipRuleSet).toHaveLength(1);
    expect(geoipRuleSet[0].outbound).toBe('🔒 国内服务');

    // Should have geoip-cn in the rule_set definitions
    const geoipProvider = parsed.route.rule_set.find((rs) => rs.tag === 'geoip-cn');
    expect(geoipProvider).toBeDefined();
    expect(geoipProvider.type).toBe('remote');
    expect(geoipProvider.url).toContain('sing-geoip');
    expect(geoipProvider.format).toBe('binary');
  });

  it('converts REJECT and REJECT-DROP template rules/groups into route action reject without block outbounds (sing-box 1.13+)', () => {
    const rendered = renderSingboxFromTemplateModel(
      {
        groups: [
          { name: '🚀 节点选择', type: 'select', members: ['HK-Node', 'DIRECT'] },
          { name: '🛑 广告拦截', type: 'select', members: ['REJECT', 'DIRECT'] },
        ],
        rules: [
          { type: 'DOMAIN-SUFFIX', value: 'ads.example.com', policy: '🛑 广告拦截' },
          { type: 'DOMAIN-KEYWORD', value: 'tracking', policy: 'REJECT' },
          { type: 'DOMAIN-SUFFIX', value: 'drop.example.com', policy: 'REJECT-DROP' },
          { type: 'FINAL', value: '', policy: '🚀 节点选择' },
        ],
      },
      { nodeList: 'trojan://password@1.2.3.4:443#HK-Node' },
    );
    const parsed = JSON.parse(rendered);

    expect(parsed.outbounds.some((outbound) => outbound.type === 'block' || outbound.tag === 'REJECT')).toBe(false);
    expect(parsed.outbounds.some((outbound) => outbound.tag === '🛑 广告拦截')).toBe(false);
    expect(parsed.route.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ domain_suffix: ['ads.example.com'], action: 'reject' }),
        expect.objectContaining({ domain_keyword: ['tracking'], action: 'reject' }),
        expect.objectContaining({ domain_suffix: ['drop.example.com'], action: 'reject', method: 'drop' }),
      ]),
    );
    for (const rule of parsed.route.rules) {
      if (rule.action === 'reject') {
        expect(rule.outbound).toBeUndefined();
      }
    }
  });

  it('adds IP bootstrap domain_resolver when custom DNS uses domain-based DoH servers', () => {
    const result = generateBuiltinSingboxConfig('trojan://password@1.2.3.4:443#TestNode', {
      customDnsOverride: JSON.stringify({
        domestic: ['https://dns.alidns.com/dns-query'],
        foreign: ['https://dns.google/dns-query'],
      }),
    });
    const parsed = JSON.parse(result);

    const bootstrap = parsed.dns.servers.find((srv) => srv.tag === 'dns-bootstrap');
    expect(bootstrap).toMatchObject({ type: 'udp', server: '223.5.5.5', server_port: 53 });
    expect(bootstrap.detour).toBeUndefined();
    const cnDns = parsed.dns.servers.find((srv) => srv.tag === 'dns-cn-1');
    const foreignDns = parsed.dns.servers.find((srv) => srv.tag === 'dns-foreign-1');
    expect(cnDns.domain_resolver).toBe('dns-bootstrap');
    expect(foreignDns.domain_resolver).toBe('dns-bootstrap');
    expect(parsed.route.default_domain_resolver).toBe('dns-bootstrap');
  });

  it('exports WireGuard as top-level endpoints instead of outbounds and preserves relay detour chains', () => {
    const wgNodes = [
      'wireguard://privKey=@1.2.3.4:51820?publickey=pubKey=&address=10.0.0.2/32&mtu=1420&reserved=1,2,3#WG-01',
      'trojan://pass@2.3.4.5:443#HK-Relay',
    ].join('\n');

    const parsed = JSON.parse(generateBuiltinSingboxConfig(wgNodes, { smartPreset: 'balanced', enableRelay: true }));

    expect(parsed.outbounds.some((o) => o.type === 'wireguard')).toBe(false);
    expect(parsed.endpoints).toHaveLength(2);

    const directWg = parsed.endpoints.find((e) => e.tag.endsWith('WG-01'));
    expect(directWg).toMatchObject({
      type: 'wireguard',
      system: false,
      address: ['10.0.0.2/32'],
      private_key: 'privKey=',
      mtu: 1420,
      peers: [
        {
          address: '1.2.3.4',
          port: 51820,
          public_key: 'pubKey=',
          allowed_ips: ['0.0.0.0/0', '::/0'],
          reserved: [1, 2, 3],
        },
      ],
    });
    expect(directWg.server).toBeUndefined();
    expect(directWg.local_address).toBeUndefined();

    const relayWg = parsed.endpoints.find((e) => e.tag.startsWith('🔗 链式代理 - '));
    expect(relayWg?.detour).toBe('🔗 中转节点');
  });

  it('never attaches tls to non-TLS protocols even when skipCertVerify is true globally', () => {
    const vmessPlain = Buffer.from(
      JSON.stringify({ v: '2', ps: 'PlainVMess', add: 'vmess.example.com', port: '80', id: 'uuid', tls: '' }),
      'utf8',
    ).toString('base64');

    const mixed = [
      'ss://YWVzLTEyOC1nY206cGFzcw@1.1.1.1:8388#SSNode',
      'socks5://user:pass@2.2.2.2:1080#SocksNode',
      'http://user:pass@3.3.3.3:8080#PlainHttp',
      'https://user:pass@4.4.4.4:443#HttpsNode',
      'snell://snellpsk@5.5.5.5:6160?version=4#SnellNode',
      `vmess://${vmessPlain}`,
      'trojan://pass@6.6.6.6:443#TrojanNode',
    ].join('\n');

    const parsed = JSON.parse(generateBuiltinSingboxConfig(mixed, { skipCertVerify: true }));
    expect(parsed.outbounds.find((o) => o.type === 'shadowsocks')?.tls).toBeUndefined();
    expect(parsed.outbounds.find((o) => o.type === 'socks')?.tls).toBeUndefined();
    expect(parsed.outbounds.find((o) => o.type === 'http' && o.tag.endsWith('PlainHttp'))?.tls).toBeUndefined();
    expect(parsed.outbounds.find((o) => o.type === 'snell')?.tls).toBeUndefined();
    expect(parsed.outbounds.find((o) => o.type === 'vmess')?.tls).toBeUndefined();
    expect(parsed.outbounds.find((o) => o.type === 'http' && o.tag.endsWith('HttpsNode'))?.tls?.insecure).toBe(true);
    expect(parsed.outbounds.find((o) => o.type === 'trojan')?.tls?.insecure).toBe(true);
  });

  it('migrates rule_set downloads to http_clients without download_detour for sing-box 1.14+ (builtin & template) and preserves legacy for <1.14', () => {
    const sfa114Ua = 'SFA/1.14.6 (814600; sing-box 1.14.6; language zh_Hans_CN)';
    expect(determineTargetFormat('SFA/1.14.6', new URLSearchParams())).toBe('singbox');

    const v114Builtin = JSON.parse(
      generateBuiltinSingboxConfig('trojan://password@1.2.3.4:443#HK', {
        smartPreset: 'balanced',
        userAgent: sfa114Ua,
      }),
    );
    expect(v114Builtin.http_clients).toEqual([{ tag: 'rule-set-http' }]);
    expect(v114Builtin.route.default_http_client).toBe('rule-set-http');
    expect(v114Builtin.route.rule_set.every((rs) => rs.download_detour === undefined)).toBe(true);
    expect(
      v114Builtin.dns.servers.filter((srv) => srv.tag.startsWith('dns-foreign-')).every((srv) => srv.detour === '🌐 DNS 出口'),
    ).toBe(true);
    expect(v114Builtin.experimental).toEqual({ cache_file: { enabled: true } });

    const v114Template = JSON.parse(
      renderSingboxFromTemplateModel(
        {
          groups: [
            { name: '🚀 节点选择', type: 'select', members: ['HK', 'DIRECT'] },
            { name: '🌐 DNS 出口', type: 'url-test', members: ['HK'] },
          ],
          rules: [
            { type: 'GEOSITE', value: 'cn', policy: 'DIRECT' },
            { type: 'FINAL', value: '', policy: '🚀 节点选择' },
          ],
        },
        {
          nodeList: 'trojan://password@1.2.3.4:443#HK',
          userAgent: sfa114Ua,
        },
      ),
    );
    expect(v114Template.http_clients).toEqual([{ tag: 'rule-set-http' }]);
    expect(v114Template.route.default_http_client).toBe('rule-set-http');
    expect(v114Template.route.rule_set.every((rs) => rs.download_detour === undefined)).toBe(true);

    const v112Nodes = [
      'trojan://password@1.2.3.4:443#HK',
      'snell://snellpsk@5.5.5.5:6160?version=4#SnellOld',
    ].join('\n');
    const v112Builtin = JSON.parse(
      generateBuiltinSingboxConfig(v112Nodes, {
        smartPreset: 'balanced',
        userAgent: 'SFA/1.12.9 (sing-box 1.12.9)',
      }),
    );
    expect(v112Builtin.http_clients).toBeUndefined();
    expect(v112Builtin.route.default_http_client).toBeUndefined();
    expect(v112Builtin.route.rule_set.every((rs) => rs.download_detour === 'DIRECT')).toBe(true);
    expect(v112Builtin.outbounds.some((o) => o.type === 'snell')).toBe(false);
  });

  it('excludes virtual info nodes and airport status nodes from DNS_PROXY_GROUP and auto-test groups when real nodes exist', () => {
    const nodes = [
      'trojan://00000000-0000-0000-0000-000000000000@127.0.0.1:443#流量剩余 100 GB',
      'trojan://dummy@8.8.4.4:443#套餐到期：2026-12-31',
      'trojan://realpass@1.2.3.4:443#🇭🇰 香港 01',
    ].join('\n');

    const parsed = JSON.parse(generateBuiltinSingboxConfig(nodes, { smartPreset: 'balanced' }));
    const dnsGroup = parsed.outbounds.find((o) => o.tag === '🌐 DNS 出口');
    const autoGroup = parsed.outbounds.find((o) => o.tag === '♻️ 自动选择');
    const fallbackGroup = parsed.outbounds.find((o) => o.tag === '🔯 故障转移');
    const manualGroup = parsed.outbounds.find((o) => o.tag === '👋 手动切换');

    expect(dnsGroup?.outbounds).toEqual(['🇭🇰 香港 01']);
    expect(autoGroup?.outbounds).toEqual(['🇭🇰 香港 01']);
    expect(fallbackGroup?.outbounds).toEqual(['🇭🇰 香港 01']);
    expect(manualGroup?.outbounds.some((tag) => tag.includes('流量剩余'))).toBe(true);
    expect(manualGroup?.outbounds.some((tag) => tag.includes('套餐到期'))).toBe(true);
  });

  it('produces clean empty-node fallback without duplicate DIRECT or dangling DNS detours, and validates snell/tuic fields', () => {
    const emptyParsed = JSON.parse(
      generateBuiltinSingboxConfig('', {
        smartPreset: 'balanced',
        userAgent: 'SFA/1.14.6 (sing-box 1.14.6)',
      }),
    );
    expect(emptyParsed.outbounds.filter((o) => o.tag === 'DIRECT')).toHaveLength(1);
    expect(emptyParsed.dns.servers.every((s) => s.detour === undefined)).toBe(true);
    expect(emptyParsed.http_clients).toEqual([{ tag: 'rule-set-http' }]);
    expect(emptyParsed.experimental).toEqual({ cache_file: { enabled: true } });

    const rendered = renderSingboxFromTemplateModel(
      {
        groups: [{ name: '🚀 节点选择', type: 'select', members: ['Snell-V3', 'Snell-V4', 'TUIC-HB'] }],
        rules: [{ type: 'FINAL', value: '', policy: '🚀 节点选择' }],
        proxies: [
          { name: 'Snell-V3', type: 'snell', server: '1.1.1.1', port: 6160, psk: 'psk3', version: 3 },
          {
            name: 'Snell-V4',
            type: 'snell',
            server: '2.2.2.2',
            port: 6160,
            psk: 'psk4',
            version: 4,
            'obfs-opts': { mode: 'http', host: 'bing.com' },
          },
          {
            name: 'TUIC-HB',
            type: 'tuic',
            server: '3.3.3.3',
            port: 443,
            uuid: '11111111-2222-3333-4444-555555555555',
            password: 'pw',
            'heartbeat-interval': 10000,
          },
        ],
      },
      { userAgent: 'sing-box/1.14.0' },
    );
    const parsed = JSON.parse(rendered);
    expect(parsed.outbounds.find((o) => o.tag === 'Snell-V3')).toBeUndefined();
    expect(parsed.outbounds.find((o) => o.tag === 'Snell-V4')).toMatchObject({
      type: 'snell',
      version: 4,
      obfs_mode: 'http',
      obfs_host: 'bing.com',
    });
    expect(parsed.outbounds.find((o) => o.tag === 'TUIC-HB')?.heartbeat).toBe('10000ms');
  });
});
