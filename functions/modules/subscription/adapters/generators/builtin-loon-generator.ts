/**
 * 内置 Loon 配置生成器（基于标准 NodeIR 流水线）
 */

import type { NodeIR } from '@misub/core/types.js';
import { parseUrlsToNodeIRs } from '@misub/core/ir';
import { getUniqueName } from '../../core/name-utils.js';
import {
  applyIniRelayGroupPair,
  formatIniProxyGroupLine,
  parseNodeUrlLines,
  POLICY_GROUP_ICONS,
  resolveBuiltinPolicyGroups,
  sanitizeIniNodeName,
  type BuiltinGeneratorOptions,
} from '../../core/client-shared.js';
import { buildLoonProxyLineFromIR } from '../../core/exporters/loon-exporter.js';
import { FINAL_FALLBACK_GROUP } from '../../templates/builtin-rules-provider.js';
import { buildVisualRulesAndProviders } from '../../core/visual-rules-builder.js';

/**
 * 生成内置 Loon 配置
 */
export function generateBuiltinLoonConfig(nodeList: string, options: BuiltinGeneratorOptions = {}): string {
  const { managedConfigUrl = '', interval = 86400 } = options;
  const nodeUrls = parseNodeUrlLines(nodeList);

  const proxyLines: string[] = [];
  const nodesWithMetadata: NodeIR[] = [];
  const usedNames = new Map<string, number>();

  const nodeIRs = parseUrlsToNodeIRs(nodeUrls, options);

  for (const ir of nodeIRs) {
    const baseName = sanitizeIniNodeName(ir.name);
    const uniqueName = getUniqueName(baseName, usedNames);
    const namedIR: NodeIR = { ...ir, name: uniqueName };

    const line = buildLoonProxyLineFromIR(namedIR, { mode: 'builtin' });
    if (line) {
      proxyLines.push(line);
      nodesWithMetadata.push(namedIR);
    }
  }

  if (proxyLines.length === 0) {
    return `[Proxy]\nDIRECT = direct\n`;
  }

  const sections: string[] = [];
  if (managedConfigUrl) {
    sections.push(`#!MANAGED-CONFIG ${managedConfigUrl} interval=${interval} strict=false`);
  }

  sections.push(`[General]
ipv6 = false
dns-server = system, 223.5.5.5, 119.29.29.29
doh-server = https://223.5.5.5/dns-query, https://120.53.53.53/dns-query
geoip-url = https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/country.mmdb
skip-proxy = 127.0.0.1, 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 100.64.0.0/10, localhost, *.local
proxy-test-url = http://www.gstatic.com/generate_204
resource-parser = https://raw.githubusercontent.com/sub-store-org/Sub-Store/master/scripts/sub-store-parser.js`);

  sections.push(`[Proxy]\nDIRECT = direct\n${proxyLines.join('\n')}`);

  const { smartPreset, isRelay, customVisualRules, proxyGroups } = resolveBuiltinPolicyGroups(
    nodesWithMetadata,
    options,
  );
  const abstractGroups = isRelay ? applyIniRelayGroupPair(proxyGroups, nodesWithMetadata) : proxyGroups;

  const proxyGroupLines = abstractGroups.map((group) =>
    formatIniProxyGroupLine(group, { iconMap: POLICY_GROUP_ICONS }),
  );

  sections.push(`[Proxy Group]\n${proxyGroupLines.join('\n')}`);

  const rawRuleLines = buildVisualRulesAndProviders('loon', {
    ...options,
    smartPreset,
    enableRelay: isRelay,
    customVisualRules,
  }).rules;
  const builtinRuleLines = rawRuleLines.filter((line): line is string => typeof line === 'string');
  const ruleLines = [
    '# 基础分流',
    'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    ...builtinRuleLines,
    `FINAL,${FINAL_FALLBACK_GROUP}`,
  ];
  sections.push(`[Rule]\n${ruleLines.filter(Boolean).join('\n')}`);

  return sections.join('\n\n') + '\n';
}
