import {
  normalizeUnifiedTemplateModel,
  type TemplateGroup,
  type TemplateRule,
  type UnifiedTemplateModelInput,
} from '../template-model.js';
import { pinRemoteRuleUrl } from '../builtin-rules-provider.js';
import { formatIniProxyGroupLine, resolveModelNodeIRs } from '../../core/client-shared.js';
import { buildLoonProxyLineFromIR } from '../../core/exporters/loon-exporter.js';

export interface RenderLoonOptions {
  nodeList?: string;
  isChinaClient?: boolean;
  [key: string]: unknown;
}

function buildGroupLine(group: TemplateGroup): string {
  return formatIniProxyGroupLine(group, { includeFilters: true, useMembersField: true });
}

function buildRuleLine(rule: TemplateRule): string | null {
  if (typeof rule === 'string') return rule;
  const type = String(rule.type || '').toUpperCase();
  if (!type || type === 'RULE-SET') return null;
  const extras = Array.isArray(rule.extras) && rule.extras.length > 0 ? `,${rule.extras.join(',')}` : '';
  if (type === 'MATCH' || type === 'FINAL') {
    return `FINAL,${rule.policy}`;
  }
  if (type === 'GEOIP') {
    return `GEOIP,${rule.value || 'CN'},${rule.policy}${extras}`;
  }
  return `${type},${rule.value},${rule.policy}${extras}`;
}

function buildRemoteRuleLine(
  rule: TemplateRule,
  { isChinaClient = false }: { isChinaClient?: boolean } = {},
): string | null {
  if (typeof rule === 'string') return null;
  const type = String(rule.type || '').toUpperCase();
  if (type !== 'RULE-SET') return null;
  if (!rule.value || !rule.policy) return null;
  return `${pinRemoteRuleUrl(rule.value, { isChinaClient })}, policy=${rule.policy}, enabled=true`;
}

export function renderLoonFromTemplateModel(model: UnifiedTemplateModelInput, options: RenderLoonOptions = {}): string {
  const normalizedModel = normalizeUnifiedTemplateModel(model);
  const nodeIRs = resolveModelNodeIRs(normalizedModel, options);
  const ruleLines = normalizedModel.rules
    .filter((rule) => typeof rule !== 'object' || rule === null || String(rule.type || '').toUpperCase() !== 'RULE-SET')
    .map(buildRuleLine)
    .filter((line): line is string => Boolean(line));

  const remoteRuleLines = normalizedModel.rules
    .filter(
      (rule) =>
        typeof rule === 'object' &&
        rule !== null &&
        (rule.source === 'remote' || String(rule.type || '').toUpperCase() === 'RULE-SET'),
    )
    .map((rule) => buildRemoteRuleLine(rule, { isChinaClient: options.isChinaClient }))
    .filter((line): line is string => Boolean(line));

  return [
    '[General]',
    'ip-mode = ipv4-preferred',
    'dns-server = 223.5.5.5, 119.29.29.29',
    'doh-server = https://223.5.5.5/dns-query, https://120.53.53.53/dns-query',
    'skip-proxy = 127.0.0.1, 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 100.64.0.0/10, localhost, *.local, elpass.app, e.crashlytics.com, captive.apple.com, ::ffff:0:0:0:0/1, ::ffff:128:0:0:0/1, fe80::/10, fc00::/7, ::1/128',
    'bypass-tun = 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 100.64.0.0/10',
    'interface-mode = auto',
    'disable-stun = true',
    'allow-udp-proxy = true',
    'allow-wifi-access = false',
    'wifi-access-http-port = 7222',
    'wifi-access-socks5-port = 7221',
    'resource-parser = https://github.com/sub-store-org/Sub-Store/releases/latest/download/sub-store-parser.loon.min.js',
    'geoip-url = https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/country.mmdb',
    'proxy-test-url = http://www.gstatic.com/generate_204',
    'internet-test-url = http://www.apple.com/library/test/success.html',

    '',
    '[Proxy]',
    ...nodeIRs
      .map((ir) => buildLoonProxyLineFromIR(ir, { mode: 'template' }))
      .filter((line): line is string => Boolean(line)),
    '',
    '[Proxy Group]',
    ...normalizedModel.groups
      .filter((group) => Array.isArray(group.members) && group.members.length > 0)
      .map(buildGroupLine)
      .filter(Boolean),
    '',
    '[Rule]',
    ...ruleLines,
    '',
    '[Remote Rule]',
    ...remoteRuleLines,
    '',
  ].join('\n');
}
