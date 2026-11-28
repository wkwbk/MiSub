import {
  normalizeUnifiedTemplateModel,
  type TemplateGroup,
  type TemplateRule,
  type UnifiedTemplateModelInput,
} from '../template-model.js';
import { pinRemoteRuleUrl } from '../builtin-rules-provider.js';
import { formatIniProxyGroupLine, resolveModelNodeIRs } from '../../core/client-shared.js';
import { buildSurgeProxyFromIR } from '../../core/exporters/surge-exporter.js';

export interface RenderSurgeOptions {
  nodeList?: string;
  isChinaClient?: boolean;
  [key: string]: unknown;
}

function buildProxyGroupLine(group: TemplateGroup): string {
  return formatIniProxyGroupLine(group, { fallbackEmptyDirect: true, useMembersField: true });
}

function buildRuleLine(rule: TemplateRule, { isChinaClient = false }: { isChinaClient?: boolean } = {}): string | null {
  if (typeof rule === 'string') return rule;
  const type = String(rule.type || '').toUpperCase();
  if (!type) return null;
  const extras = Array.isArray(rule.extras) && rule.extras.length > 0 ? `,${rule.extras.join(',')}` : '';
  if (type === 'RULE-SET') {
    return `RULE-SET,${pinRemoteRuleUrl(String(rule.value || ''), { isChinaClient })},${rule.policy}${extras}`;
  }
  if (type === 'MATCH' || type === 'FINAL') return `FINAL,${rule.policy}`;
  if (type === 'GEOIP') return `GEOIP,${rule.value || 'CN'},${rule.policy}${extras}`;
  return `${type},${rule.value},${rule.policy}${extras}`;
}

export function renderSurgeFromTemplateModel(
  model: UnifiedTemplateModelInput,
  options: RenderSurgeOptions = {},
): string {
  const normalizedModel = normalizeUnifiedTemplateModel(model);
  const nodeIRs = resolveModelNodeIRs(normalizedModel, options);

  const exported = nodeIRs
    .map((ir) => buildSurgeProxyFromIR(ir, { mode: 'template' }))
    .filter((item): item is NonNullable<typeof item> => Boolean(item));

  const proxyLines = exported.map((item) => item.proxyLine);
  const wireguardSections = exported
    .map((item) => item.wireguardSection)
    .filter((section): section is string => Boolean(section));

  const wireguardBlock = wireguardSections.join('\n\n');
  const groupLines = normalizedModel.groups
    .filter((group) => Array.isArray(group.members) && group.members.length > 0)
    .map(buildProxyGroupLine)
    .filter(Boolean);
  const ruleLines = normalizedModel.rules
    .map((rule) => buildRuleLine(rule, { isChinaClient: options.isChinaClient }))
    .filter((line): line is string => Boolean(line));

  return [
    '[General]',
    'loglevel = notify',
    'dns-server = 223.5.5.5, 119.29.29.29',
    'encrypted-dns-server = https://223.5.5.5/dns-query, https://120.53.53.53/dns-query',
    'skip-proxy = 127.0.0.1, 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 100.64.0.0/10, localhost, *.local, elpass.app, e.crashlytics.com, captive.apple.com, ::ffff:0:0:0:0/1, ::ffff:128:0:0:0/1, fe80::/10, fc00::/7, ::1/128',
    'bypass-tun = 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 100.64.0.0/10',
    'ipv6 = true',
    'ipv6-vif = auto',
    'internet-test-url = http://www.apple.com/library/test/success.html',
    'proxy-test-url = http://www.gstatic.com/generate_204',
    'test-timeout = 5',
    '',
    '[Proxy]',
    ...proxyLines,
    '',
    ...(wireguardBlock ? [wireguardBlock, ''] : []),
    '[Proxy Group]',
    ...groupLines,
    '',
    '[Rule]',
    ...ruleLines,
    '',
  ].join('\n');
}
