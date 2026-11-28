/**
 * 内置 Quantumult X 配置生成器（基于标准 NodeIR 流水线）
 * 输出格式对齐项目中的 Quantumult X parser，确保可解析回节点 URL。
 */

import type { NodeIR } from '@misub/core/types.js';
import { parseUrlsToNodeIRs } from '@misub/core/ir';
import { getUniqueName } from '../../core/name-utils.js';
import {
  buildQuanxProxyLineFromIR,
  parseNodeUrlLines,
  POLICY_GROUP_ICONS,
  resolveBuiltinPolicyGroups,
  sanitizeIniNodeName,
  type BuiltinGeneratorOptions,
} from '../../core/client-shared.js';
import { FINAL_FALLBACK_GROUP } from '../../templates/builtin-rules-provider.js';
import { buildVisualRulesAndProviders } from '../../core/visual-rules-builder.js';

export function generateBuiltinQuanxConfig(nodeList: string, options: BuiltinGeneratorOptions = {}): string {
  const { managedConfigUrl = '', interval = 86400 } = options;
  const nodeUrls = parseNodeUrlLines(nodeList);

  const proxyLines: string[] = [];
  const nodesWithMetadata: NodeIR[] = [];
  const usedNames = new Map<string, number>();

  const nodeIRs = parseUrlsToNodeIRs(nodeUrls, options);

  for (const ir of nodeIRs) {
    const baseName = sanitizeIniNodeName(ir.name, { stripQuotesAndSemicolon: true });
    const uniqueName = getUniqueName(baseName, usedNames);
    const namedIR: NodeIR = { ...ir, name: uniqueName };

    const line = buildQuanxProxyLineFromIR(namedIR, { sanitizeTag: true, includeFastOpen: true });
    if (!line) continue;

    proxyLines.push(line);
    nodesWithMetadata.push(namedIR);
  }

  if (proxyLines.length === 0) {
    const header = managedConfigUrl ? `#!MANAGED-CONFIG ${managedConfigUrl} interval=${interval} strict=false\n\n` : '';
    return `${header}[general]\nserver_check_url = http://www.gstatic.com/generate_204\nexcluded_routes = 192.168.0.0/16, 172.16.0.0/12, 100.64.0.0/10, 10.0.0.0/8\n\n[dns]\nno-ipv6\nserver = 223.5.5.5\nserver = 119.29.29.29\ndoh-server = https://223.5.5.5/dns-query\n\n[server_remote]\n\n[server_local]\n\n[rewrite_remote]\n\n[rewrite_local]\n\n[mitm]\n`;
  }

  const sections: string[] = [];
  if (managedConfigUrl) {
    sections.push(`#!MANAGED-CONFIG ${managedConfigUrl} interval=${interval} strict=false`);
  }

  sections.push(
    `[general]\nserver_check_url = http://www.gstatic.com/generate_204\nexcluded_routes = 192.168.0.0/16, 172.16.0.0/12, 100.64.0.0/10, 10.0.0.0/8`,
  );
  sections.push(`[dns]\nno-ipv6\nserver = 223.5.5.5\nserver = 119.29.29.29\ndoh-server = https://223.5.5.5/dns-query`);
  sections.push(`[server_remote]`);
  sections.push(`[server_local]\n${proxyLines.join('\n')}`);

  const {
    smartPreset,
    isRelay,
    customVisualRules,
    proxyGroups: abstractGroups,
  } = resolveBuiltinPolicyGroups(nodesWithMetadata, options);

  const groupLines = abstractGroups.map((group) => {
    const normalizePolicyMember = (member: string): string => {
      const upper = String(member || '').toUpperCase();
      if (upper === 'DIRECT') return 'direct';
      if (upper === 'REJECT' || upper === 'REJECT-DROP') return 'reject';
      return member;
    };

    let type = 'static';
    if (group.type === 'url-test') type = 'url-latency-benchmark';
    if (group.type === 'fallback') type = 'available';

    const members = group.proxies.map(normalizePolicyMember).join(', ');
    const icon = POLICY_GROUP_ICONS[group.name] ? `, img-url=${POLICY_GROUP_ICONS[group.name]}` : '';
    const extra = type === 'url-latency-benchmark' ? ', check-interval=300, tolerance=50' : '';
    return `${type}=${group.name}, ${members}${extra}${icon}`;
  });

  sections.push(`[policy]\n${groupLines.join('\n')}`);

  const rawRules = buildVisualRulesAndProviders('quanx', {
    ...options,
    smartPreset,
    enableRelay: isRelay,
    customVisualRules,
  }).rules.filter((rule): rule is string => typeof rule === 'string');
  const remoteRules = rawRules
    .filter((r) => r.startsWith('filter_remote'))
    .map((r) => r.replace(/^filter_remote,\s*/i, ''));
  const localRules = rawRules
    .filter((r) => !r.startsWith('filter_remote'))
    .map((rule) =>
      rule
        .replace(/^HOST-SUFFIX/i, 'host-suffix')
        .replace(/^HOST-KEYWORD/i, 'host-keyword')
        .replace(/^HOST,/i, 'host,')
        .replace(/^IP-CIDR/i, 'ip-cidr')
        .replace(/^GEOIP/i, 'geoip')
        .replace(/^FINAL/i, 'final')
        .replace(/,\s*DIRECT\b/g, ', direct')
        .replace(/,\s*REJECT\b/g, ', reject'),
    );

  const localRuleLines = [
    '; 基础分流',
    'host-suffix, localhost, direct',
    'host-suffix, local, direct',
    'ip-cidr, 127.0.0.0/8, direct',
    'ip-cidr, 10.0.0.0/8, direct',
    'ip-cidr, 100.64.0.0/10, direct',
    'ip-cidr, 172.16.0.0/12, direct',
    'ip-cidr, 192.168.0.0/16, direct',
    ...localRules,
    ...(!localRules.some((r) => /^final\b/i.test(r)) ? [`final, ${FINAL_FALLBACK_GROUP}`] : []),
  ];

  sections.push(`[filter_remote]\n${remoteRules.join('\n')}`);
  sections.push(`[filter_local]\n${localRuleLines.filter(Boolean).join('\n')}`);
  sections.push(`[rewrite_remote]`);
  sections.push(`[rewrite_local]`);
  sections.push(`[mitm]`);

  return sections.join('\n\n') + '\n';
}
