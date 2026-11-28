/**
 * 内置 Surge 配置生成器（基于标准 NodeIR 流水线）
 * 严格遵循 Surge 官方文档 https://manual.nssurge.com/policy/proxy.html
 *
 * 支持协议：SS、VMess、Trojan、Snell、TUIC、Hysteria2、AnyTLS、WireGuard、HTTP(S)、SOCKS5
 * 注意：Surge 不支持 VLESS 协议，VLESS 节点会被跳过
 */

import type { NodeIR } from '@misub/core/types.js';
import { parseUrlsToNodeIRs } from '@misub/core/ir';
import { getUniqueName } from '../../core/name-utils.js';
import {
  applyIniRelayGroupPair,
  formatIniProxyGroupLine,
  parseNodeUrlLines,
  resolveBuiltinPolicyGroups,
  sanitizeIniNodeName,
  type BuiltinGeneratorOptions,
} from '../../core/client-shared.js';
import { buildSurgeProxyFromIR } from '../../core/exporters/surge-exporter.js';
import { FINAL_FALLBACK_GROUP } from '../../templates/builtin-rules-provider.js';
import { applySurgeBaseConfigOverride, buildVisualRulesAndProviders } from '../../core/visual-rules-builder.js';

interface SurgeProxyResult {
  proxyLine: string;
  wireguardSection?: string;
  nodeIR?: NodeIR;
}

/**
 * 生成完整的内置 Surge 配置
 */
export function generateBuiltinSurgeConfig(nodeList: string, options: BuiltinGeneratorOptions = {}): string {
  const { managedConfigUrl = '', interval = 86400 } = options;
  const nodeUrls = parseNodeUrlLines(nodeList);

  const results: SurgeProxyResult[] = [];
  const proxyNames: string[] = [];

  const nodeIRs = parseUrlsToNodeIRs(nodeUrls, options);

  for (const ir of nodeIRs) {
    const result = buildSurgeProxyFromIR(ir, { mode: 'builtin' });
    if (result) {
      results.push({ ...result, nodeIR: ir });
      proxyNames.push(sanitizeIniNodeName(ir.name));
    }
  }

  const usedNames = new Map<string, number>();
  const finalResults: SurgeProxyResult[] = [];
  const finalProxyNames: string[] = [];

  for (let i = 0; i < results.length; i++) {
    const baseName = proxyNames[i];
    const uniqueName = getUniqueName(baseName, usedNames);
    if (uniqueName !== baseName) {
      const updatedResult = { ...results[i] };
      updatedResult.proxyLine = results[i].proxyLine.replace(`${baseName} = `, `${uniqueName} = `);
      const prevWg = results[i].wireguardSection;
      if (updatedResult.wireguardSection && prevWg) {
        updatedResult.wireguardSection = prevWg.replace(
          new RegExp(`WG_${escapeRegExp(baseName.replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]/g, '_'))}`, 'g'),
          `WG_${uniqueName.replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]/g, '_')}`,
        );
      }
      finalResults.push(updatedResult);
      finalProxyNames.push(uniqueName);
    } else {
      finalResults.push(results[i]);
      finalProxyNames.push(baseName);
    }
  }

  if (finalResults.length === 0) {
    return `[General]\nloglevel = notify\n\n[Proxy]\nDIRECT = direct\n\n[Proxy Group]\n\n[Rule]\nFINAL,DIRECT\n`;
  }

  const finalProxyLines = finalResults.map((r) => r.proxyLine);
  const wireguardSections = finalResults
    .map((r) => r.wireguardSection)
    .filter((section): section is string => Boolean(section));

  const sections: string[] = [];
  const managedLine = managedConfigUrl
    ? `#!MANAGED-CONFIG ${managedConfigUrl} interval=${interval} strict=false\n\n`
    : '';

  sections.push(`${managedLine}[General]
loglevel = notify
skip-proxy = 127.0.0.1, 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 100.64.0.0/10, localhost, *.local
dns-server = 119.29.29.29, 223.5.5.5, system
encrypted-dns-server = https://223.5.5.5/dns-query, https://120.53.53.53/dns-query`);

  sections.push(`[Proxy]\nDIRECT = direct\n${finalProxyLines.join('\n')}`);

  const proxiesForGrouping = finalProxyNames.map((name, index) => ({
    tag: name,
    name,
    metadata: finalResults[index].nodeIR?.metadata,
  }));

  const { smartPreset, isRelay, customVisualRules, advancedBaseConfig, proxyGroups } = resolveBuiltinPolicyGroups(
    proxiesForGrouping,
    options,
  );
  const abstractGroups = isRelay ? applyIniRelayGroupPair(proxyGroups, proxiesForGrouping) : proxyGroups;

  const proxyGroupLines = abstractGroups.map((group) => formatIniProxyGroupLine(group));

  sections.push(`[Proxy Group]\n${proxyGroupLines.join('\n')}`);

  const rawRuleLines = buildVisualRulesAndProviders('surge', {
    ...options,
    smartPreset,
    enableRelay: isRelay,
    customVisualRules,
  }).rules;
  const builtinRuleLines = rawRuleLines.filter((line): line is string => typeof line === 'string');
  const ruleLines = [
    '# 基础分流',
    'DOMAIN-SUFFIX,localhost,DIRECT',
    'IP-CIDR,127.0.0.1/8,DIRECT,no-resolve',
    'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    ...builtinRuleLines,
    `FINAL,${FINAL_FALLBACK_GROUP},dns-failed`,
  ];
  sections.push(`[Rule]\n${ruleLines.filter(Boolean).join('\n')}`);

  if (wireguardSections.length > 0) {
    sections.push(wireguardSections.join('\n\n'));
  }

  const finalSections = advancedBaseConfig?.baseConfig?.surge
    ? applySurgeBaseConfigOverride(sections, advancedBaseConfig.baseConfig.surge, managedLine)
    : sections;

  return finalSections.join('\n\n') + '\n';
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
