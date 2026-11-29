/**
 * 内置 Sing-Box 配置生成器（基于标准 NodeIR 流水线）
 * 将节点 URL 解析为 NodeIR 后直接导出为 sing-box JSON 配置。
 */

import { parseUrlsToNodeIRs } from '@misub/core/ir';
import { getUniqueName } from '../../core/name-utils.js';
import {
  FINAL_FALLBACK_GROUP,
  getSingboxDnsRuleSet,
  type SingboxRuleSetDefinition,
} from '../../templates/builtin-rules-provider.js';
import { buildSingboxDnsConfig, DNS_PROXY_GROUP } from '../../security/safe-dns.js';
import { SINGBOX_SNIFF_RULE } from '../../core/sniffing-config.js';
import {
  applySingboxBaseConfigOverride,
  buildVisualRulesAndProviders,
  type SingboxVisualRule,
} from '../../core/visual-rules-builder.js';
import {
  buildSingboxConfigEnvelope,
  buildSingboxEndpointFromIR,
  buildSingboxOutboundFromIR,
  DEFAULT_TEST_URL,
  materializeRelayChainNodes,
  parseNodeUrlLines,
  resolveBuiltinPolicyGroups,
  SINGBOX_LOCAL_ROUTE_RULES,
  type BuiltinGeneratorOptions,
  type SingboxEndpoint,
  type SingboxOutbound,
} from '../../core/client-shared.js';
import { isSingbox114OrLater, isSingboxBefore114 } from '../../core/user-agent-utils.js';

function sanitizeName(name: string | undefined | null): string {
  if (!name) return 'Untitled';
  const safe = String(name)
    .replace(/\s+/g, ' ')
    .replace(/[\r\n\t]/g, ' ')
    .trim();
  return safe || 'Untitled';
}

export function generateBuiltinSingboxConfig(nodeList: string, options: BuiltinGeneratorOptions = {}): string {
  const nodeUrls = parseNodeUrlLines(nodeList);
  const useHttpClients = isSingbox114OrLater(options.userAgent, options.searchParams);
  const allowSnell = !isSingboxBefore114(options.userAgent, options.searchParams);

  const outbounds: SingboxOutbound[] = [];
  const endpoints: SingboxEndpoint[] = [];
  const allProxyItems: Array<Record<string, unknown> & { name: string; tag?: string }> = [];
  const usedNames = new Map<string, number>();
  const nodeEntries: Array<{ tag: string; item: SingboxOutbound | SingboxEndpoint }> = [];

  const nodeIRs = parseUrlsToNodeIRs(nodeUrls, options);

  for (const ir of nodeIRs) {
    const baseName = sanitizeName(ir.name);
    const uniqueName = getUniqueName(baseName, usedNames);
    const irWithUniqueName = { ...ir, name: uniqueName };

    const endpoint = buildSingboxEndpointFromIR(irWithUniqueName);
    if (endpoint) {
      endpoints.push(endpoint);
      nodeEntries.push({ tag: endpoint.tag, item: endpoint });
      allProxyItems.push({
        ...endpoint,
        name: endpoint.tag,
        protocol: ir.protocol,
        server: ir.server,
        port: ir.port,
        auth: ir.auth,
        metadata: ir.metadata,
      });
      continue;
    }

    const outbound = buildSingboxOutboundFromIR(irWithUniqueName, { allowSnell });
    if (outbound) {
      outbounds.push(outbound);
      nodeEntries.push({ tag: outbound.tag, item: outbound });
      allProxyItems.push({
        ...outbound,
        name: outbound.tag,
        protocol: ir.protocol,
        server: ir.server,
        port: ir.port,
        auth: ir.auth,
        metadata: ir.metadata,
      });
    }
  }

  const resolved = resolveBuiltinPolicyGroups(allProxyItems, options);
  const { smartPreset, isRelay, customVisualRules, advancedBaseConfig } = resolved;
  let proxyGroups = resolved.proxyGroups;

  if (isRelay) {
    const relay = materializeRelayChainNodes({
      nameKey: 'tag',
      linkKey: 'detour',
      publicItems: nodeEntries.map(({ item }) => item),
      proxyGroups,
      allProxiesForPrune: allProxyItems,
    });
    if (relay.items.length > 0) {
      outbounds.splice(
        0,
        outbounds.length,
        ...(relay.items.filter((item) => item.type !== 'wireguard') as SingboxOutbound[]),
      );
      endpoints.splice(
        0,
        endpoints.length,
        ...(relay.items.filter((item) => item.type === 'wireguard') as SingboxEndpoint[]),
      );
    }
    proxyGroups = relay.proxyGroups;
  }

  const groupOutbounds = proxyGroups.map((group) => {
    let type = 'selector';
    if (group.type === 'url-test') type = 'urltest';
    if (group.type === 'fallback') type = 'urltest';

    return {
      tag: group.name,
      type,
      outbounds: group.proxies,
      ...(type === 'selector' && group.proxies.length > 0 ? { default: group.proxies[0] } : {}),
      ...(type === 'urltest'
        ? {
            url: DEFAULT_TEST_URL,
            interval: '10m',
            tolerance: 50,
            idle_timeout: '30m',
          }
        : {}),
    };
  });

  const visualOutput = buildVisualRulesAndProviders('singbox', {
    ...options,
    smartPreset,
    enableRelay: isRelay,
    customVisualRules,
  });
  const dnsCnRuleSet = getSingboxDnsRuleSet(options);
  const seenTags = new Set([dnsCnRuleSet.tag]);
  const ruleSets: SingboxRuleSetDefinition[] = [
    dnsCnRuleSet,
    ...visualOutput.singboxRuleSets.filter((item) => {
      if (seenTags.has(item.tag)) return false;
      seenTags.add(item.tag);
      return true;
    }),
  ];
  const routeRules: Array<Record<string, unknown>> = [
    { ...SINGBOX_SNIFF_RULE },
    ...SINGBOX_LOCAL_ROUTE_RULES.map((r): Record<string, unknown> => ({ ...r })),
    ...visualOutput.rules
      .filter((r): r is SingboxVisualRule => typeof r === 'object' && r !== null)
      .map((r): Record<string, unknown> => ({ ...r })),
  ];

  const dnsConfig = buildSingboxDnsConfig(options.customDnsOverride || '', {
    mode: options.dnsMode,
    proxyGroup: DNS_PROXY_GROUP,
  });

  let config: Record<string, unknown> = buildSingboxConfigEnvelope({
    dnsConfig,
    proxyOutbounds: outbounds,
    endpoints,
    groupOutbounds,
    finalOutbound: FINAL_FALLBACK_GROUP,
    ruleSets,
    routeRules,
    useHttpClients,
    clashApi: advancedBaseConfig?.enableClashApi
      ? {
          external_controller: advancedBaseConfig.externalController || '0.0.0.0:9090',
          external_ui: 'ui',
          ...(advancedBaseConfig.externalUiDownloadUrl
            ? { external_ui_download_url: advancedBaseConfig.externalUiDownloadUrl }
            : {}),
        }
      : null,
  });

  if (advancedBaseConfig?.baseConfig?.singbox) {
    config = applySingboxBaseConfigOverride(
      config as { route?: Record<string, unknown>; [key: string]: unknown },
      advancedBaseConfig.baseConfig.singbox,
    );
  }

  return JSON.stringify(config, null, 2) + '\n';
}
