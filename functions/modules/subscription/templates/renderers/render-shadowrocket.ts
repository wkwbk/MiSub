import type { ClashProxy, NodeIR } from '@misub/core/types.js';
import { ensureNodeIR } from '@misub/core/ir';
import { pinRemoteRuleUrl } from '../builtin-rules-provider.js';
import {
  normalizeUnifiedTemplateModel,
  type ShadowrocketClashGroup,
  type ShadowrocketClashSource,
  type TemplateRule,
  type UnifiedTemplateModelInput,
} from '../template-model.js';
import { applyMihomoChainProxy } from '../../core/mihomo-chain-proxy.js';
import { shadowrocketProxyNames, sortShadowrocketProxies } from '../../core/shadowrocket-order.js';
import { formatShadowrocketRuleBundle, type ShadowrocketRuleBundleEntry } from '../../core/shadowrocket-rule-bundle.js';
import { resolveModelNodeIRs } from '../../core/client-shared.js';
import { buildShadowrocketProxyFromIR, renderShadowrocketProxy } from '../../core/exporters/shadowrocket-exporter.js';

export { renderShadowrocketProxy, type ShadowrocketClashGroup, type ShadowrocketClashSource };

export interface RenderShadowrocketOptions {
  managedConfigUrl?: string;
  interval?: number;
  preferredProxyKeys?: string[];
  compactNames?: boolean;
  isChinaClient?: boolean;
  ruleBundle?: ShadowrocketRuleBundleEntry[] | null;
  [key: string]: unknown;
}

interface ParsedShadowrocketRule {
  type: string;
  value: string;
  policy: string;
  extras: string[];
}

const YOUTUBE_API_HOSTS = new Set([
  'youtube.googleapis.com',
  'youtubeembeddedplayer.googleapis.com',
  'youtubei.googleapis.com',
]);

const PROTECTED_POLICY_PATTERN =
  /(?:-|_|\s)US$|人工智能|(?:^|[^a-z])(ai|claude|openai|gemini|grok|mistral|deepseek|perplexity|copilot)(?=$|[^a-z])/i;

function isProtectedPolicy(name = ''): boolean {
  return PROTECTED_POLICY_PATTERN.test(String(name || ''));
}

function scalar(value: unknown): string {
  return String(value ?? '')
    .replace(/[\r\n]/g, ' ')
    .replace(/[,="\\]/g, ' ')
    .trim();
}

function policyName(value: unknown): string {
  const name = scalar(value);
  return name || 'Untitled';
}

function parseRuleString(rawRule: TemplateRule): ParsedShadowrocketRule | null {
  if (rawRule && typeof rawRule === 'object') {
    return {
      type: String(rawRule.type || '').toLowerCase(),
      value: typeof rawRule.value === 'string' ? rawRule.value : '',
      policy: typeof rawRule.policy === 'string' && rawRule.policy ? rawRule.policy : 'DIRECT',
      extras: Array.isArray(rawRule.extras) ? rawRule.extras : [],
    };
  }
  const parts = String(rawRule || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;
  const type = parts[0].toLowerCase();
  if (type === 'match' || type === 'final') {
    return {
      type,
      value: '',
      policy: parts[1],
      extras: parts.slice(2),
    };
  }
  return {
    type,
    value: parts[1] || '',
    policy: parts[2] || parts[1],
    extras: parts.slice(3),
  };
}

function orderYouTubeApiRules(rules: ParsedShadowrocketRule[]): ParsedShadowrocketRule[] {
  const googleRule = rules.findIndex(
    (rule) => rule.type === 'domain-suffix' && rule.value === 'googleapis.com' && /google/i.test(rule.policy || ''),
  );
  if (googleRule < 0) return rules;

  const youtubeRules: ParsedShadowrocketRule[] = [];
  const youtubeSet = new Set<ParsedShadowrocketRule>();
  for (const rule of rules.slice(googleRule + 1)) {
    if (rule.type === 'domain' && /youtube/i.test(rule.policy || '') && YOUTUBE_API_HOSTS.has(rule.value)) {
      youtubeRules.push(rule);
      youtubeSet.add(rule);
    }
  }
  if (youtubeRules.length === 0) return rules;
  return [...rules.slice(0, googleRule), ...youtubeRules, ...rules.slice(googleRule).filter((r) => !youtubeSet.has(r))];
}

function resolveDirectResolvers(dnsConfig: Record<string, unknown> = {}): string[] {
  const rawList = Array.isArray(dnsConfig?.['direct-nameserver']) ? dnsConfig['direct-nameserver'] : [];
  const cleaned = rawList
    .map((val) =>
      String(val || '')
        .replace(/#.*$/i, '')
        .replace(/^udp:\/\//i, '')
        .trim(),
    )
    .filter((val) => /^(?:https:\/\/|tls:\/\/|quic:\/\/|\d+\.\d+\.\d+\.\d+(?::\d+)?$)/i.test(val));
  return cleaned.length > 0 ? cleaned : ['https://223.5.5.5/dns-query', 'https://1.12.12.12/dns-query'];
}

export function renderShadowrocketConfigFromClash(
  source: ShadowrocketClashSource = {},
  options: RenderShadowrocketOptions = {},
): string {
  const {
    managedConfigUrl = '',
    interval = 86400,
    preferredProxyKeys = [],
    compactNames = true,
    isChinaClient = false,
    ruleBundle = null,
  } = options;

  const rawProxies = Array.isArray(source.proxies) ? source.proxies : [];
  const rawGroups = Array.isArray(source['proxy-groups']) ? source['proxy-groups'] : [];
  const rawRules = Array.isArray(source.rules) ? source.rules : [];
  const ruleProviders = source['rule-providers'] || {};

  const parsedRules = rawRules.map(parseRuleString).filter((item): item is ParsedShadowrocketRule => Boolean(item));
  const nodeIRs = rawProxies.map((proxy) => ensureNodeIR(proxy)).filter((ir): ir is NodeIR => ir !== null);
  const sortedProxies = sortShadowrocketProxies(nodeIRs, preferredProxyKeys);

  // 为每条代理生成安全且唯一的 Shadowrocket 名称（建立原名 -> 输出名映射）
  const groupNames = rawGroups.map((group) => group?.name).filter((name): name is string => Boolean(name));
  const targetProxyNames = shadowrocketProxyNames(sortedProxies, groupNames, { compact: compactNames });
  const aliases = new Map<string, string>();
  sortedProxies.forEach((ir, index) => {
    if (ir?.name) aliases.set(ir.name, targetProxyNames[index]);
  });

  const occupied = new Set([...targetProxyNames, ...groupNames]);
  for (const original of groupNames) {
    if (/^(?:PROXY|DIRECT|REJECT|REJECT-DROP|PASS|COMPATIBLE)$/i.test(original)) {
      let alias = /^proxy$/i.test(original) ? 'MiSub 默认代理' : `MiSub ${original}`;
      while (occupied.has(alias)) alias += ' 2';
      aliases.set(original, alias);
      occupied.add(alias);
      continue;
    }
    const clean = scalar(original);
    if (clean !== original) {
      let alias = clean || 'Group';
      while (occupied.has(alias)) alias += ' 2';
      aliases.set(original, alias);
      occupied.add(alias);
    }
  }

  const resolvePolicy = (value: unknown): string => {
    const key = String(value || '');
    return aliases.get(key) ?? policyName(key);
  };

  const proxyLines: string[] = [];
  const wireguardSections: string[] = [];
  const validOriginalProxyNames = new Set<string>();

  sortedProxies.forEach((ir, index) => {
    const outName = targetProxyNames[index];
    const rendered = buildShadowrocketProxyFromIR(ir, outName);
    if (!rendered) return;
    proxyLines.push(rendered.proxyLine);
    if (rendered.wireguardSection) wireguardSections.push(rendered.wireguardSection);
    if (ir?.name) validOriginalProxyNames.add(ir.name);
  });

  const primaryDnsGroup =
    rawGroups.find((g) => /DNS.*出口/i.test(g?.name || ''))?.name ||
    rawGroups.find((g) => isProtectedPolicy(g?.name || ''))?.name ||
    groupNames[0] ||
    '';
  const foreignDns = primaryDnsGroup
    ? ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query']
        .map((resolver) => `${resolver}#proxy=${encodeURIComponent(resolvePolicy(primaryDnsGroup))}`)
        .join(',')
    : 'https://1.1.1.1/dns-query,https://8.8.8.8/dns-query';
  const directDnsList = resolveDirectResolvers(source.dns);

  const managedLine = managedConfigUrl
    ? `#!MANAGED-CONFIG ${managedConfigUrl} interval=${interval} strict=false\n`
    : '';

  const sections = [
    ...(managedLine ? [managedLine.trimEnd()] : []),
    '# MiSub native Shadowrocket configuration',
    '[General]',
    'ipv6 = false',
    'prefer-ipv6 = false',
    'dns-direct-system = false',
    `dns-server = ${foreignDns}`,
    `direct-dns-server = ${directDnsList.join(',')}`,
    `proxy-dns-server = ${directDnsList.join(',')}`,
    `fallback-dns-server = ${foreignDns}`,
    'udp-policy-not-supported-behaviour = REJECT',
    '',
    '[Proxy]',
    'DIRECT = direct',
    ...proxyLines,
    '',
  ];

  if (wireguardSections.length > 0) {
    sections.push(...wireguardSections, '');
  }

  // [Proxy Group]
  sections.push('[Proxy Group]');
  const ranks = new Map(sortedProxies.map((proxy, index) => [proxy.name, index]));
  const priorityOrder = ['OpenAI-US', 'Claude-US', 'Gemini-US', 'Google-US', 'PROXY', '🚀 节点选择', '🌍 总出口'];
  const groupRank = (g: ShadowrocketClashGroup): number => {
    const idx = priorityOrder.indexOf(g?.name || '');
    return idx >= 0 ? idx : priorityOrder.length;
  };
  const validGroupNameSet = new Set(groupNames);
  const orderedGroups = [...rawGroups].sort((a, b) => groupRank(a) - groupRank(b));

  for (const group of orderedGroups) {
    if (!group?.name) continue;
    const rawType = String(group.type || 'select').toLowerCase();
    const srType =
      rawType === 'url-test' || rawType === 'load-balance'
        ? 'url-test'
        : rawType === 'fallback'
          ? 'fallback'
          : 'select';

    let members = (Array.isArray(group.proxies) ? group.proxies : []).filter((m) => {
      if (!m) return false;
      const upper = String(m).toUpperCase();
      if (['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS'].includes(upper)) {
        return srType === 'select';
      }
      return validOriginalProxyNames.has(m) || validGroupNameSet.has(m);
    });

    members = [...members].sort((a, b) => (ranks.get(a) ?? 10000) - (ranks.get(b) ?? 10000));
    if (members.length === 0) {
      members = isProtectedPolicy(group.name) ? ['REJECT'] : ['DIRECT'];
    }

    const extras = [`hidden=${group.hidden ? 1 : 0}`];
    if (srType === 'select' && members.length > 0) {
      extras.push(`policy-select-name=${resolvePolicy(members[0])}`);
    }
    if (srType === 'url-test' || srType === 'fallback') {
      extras.push(`url=${scalar(group.url || 'http://www.gstatic.com/generate_204')}`);
      extras.push(`interval=${Number(group.interval) || 300}`);
      if (group.tolerance !== undefined) extras.push(`tolerance=${Number(group.tolerance) || 50}`);
    }
    if (group.timeout !== undefined) {
      extras.push(`timeout=${Math.max(1, Math.ceil(Number(group.timeout) / 1000))}`);
    }

    sections.push(
      `${resolvePolicy(group.name)} = ${srType}, ${members.map(resolvePolicy).join(', ')}, ${extras.join(', ')}`,
    );
  }

  // [Rule]
  sections.push('', '[Rule]');
  const renderedRules: string[] = [];
  for (const rule of orderYouTubeApiRules(parsedRules)) {
    const type = String(rule.type || '').toLowerCase();
    if (!type) continue;
    // 跳过 Shadowrocket 不支持的进程级规则与 Clash 独有规则类型
    if (type.startsWith('process-')) continue;

    let value = rule.value;
    if (type === 'rule-set') {
      const provider = ruleProviders?.[value];
      if (provider?.format === 'mrs' || /\.mrs$/i.test(String(provider?.url || value || ''))) {
        continue;
      }
      if (provider?.url) {
        value = pinRemoteRuleUrl(provider.url, { isChinaClient });
      } else if (/^https?:\/\//i.test(value)) {
        value = pinRemoteRuleUrl(value, { isChinaClient });
      } else {
        continue;
      }
    }

    const rawPolicy = String(rule.policy || 'DIRECT');
    const ruleExtras = Array.isArray(rule.extras) ? rule.extras : [];
    const useSelectedProxy = ruleExtras.includes('use-selected-proxy');
    const filteredExtras = ruleExtras.filter((extra) => extra !== 'use-selected-proxy');

    if (
      ['domain', 'domain-suffix', 'domain-keyword'].includes(type) &&
      (isProtectedPolicy(rawPolicy) || /youtube/i.test(rawPolicy)) &&
      !filteredExtras.includes('force-remote-dns')
    ) {
      filteredExtras.push('force-remote-dns');
    }

    const outPolicy = useSelectedProxy
      ? 'PROXY'
      : ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS'].includes(rawPolicy.toUpperCase())
        ? rawPolicy.toUpperCase()
        : resolvePolicy(rawPolicy);

    if (type === 'match' || type === 'final') {
      renderedRules.push(`FINAL,${outPolicy}`);
    } else if (type === 'geoip') {
      renderedRules.push(['GEOIP', scalar(value || 'CN'), outPolicy, ...filteredExtras].join(','));
    } else {
      renderedRules.push([type.toUpperCase(), scalar(value), outPolicy, ...filteredExtras].join(','));
    }
  }

  if (renderedRules.length === 0) {
    const fallbackGroup = groupNames[0] ? resolvePolicy(groupNames[0]) : 'DIRECT';
    renderedRules.push(`FINAL,${fallbackGroup}`);
  }

  if (Array.isArray(ruleBundle) && ruleBundle.length > 0) {
    const hasProxyGroup = groupNames.includes('PROXY') || groupNames.includes('🚀 节点选择');
    const managedProxyName = groupNames.includes('PROXY') ? resolvePolicy('PROXY') : resolvePolicy('🚀 节点选择');
    if (hasProxyGroup) {
      const finalIndex = renderedRules.findIndex((line) => /^FINAL,/i.test(line));
      const existingKeys = new Set(renderedRules.map((line) => line.split(',').slice(0, 2).join(',')));
      const bundledText = formatShadowrocketRuleBundle(ruleBundle, managedProxyName, existingKeys);
      if (bundledText) {
        if (finalIndex >= 0) {
          renderedRules.splice(finalIndex, 0, bundledText);
        } else {
          renderedRules.push(bundledText);
        }
      }
    }
  }

  sections.push(...renderedRules);
  return sections.join('\n') + '\n';
}

export function renderShadowrocketFromTemplateModel(
  model: UnifiedTemplateModelInput,
  options: RenderShadowrocketOptions = {},
): string {
  const normalizedModel = normalizeUnifiedTemplateModel(model);
  if (Array.isArray(normalizedModel.extras?.chainProxy)) {
    applyMihomoChainProxy(normalizedModel, {
      enableDialerProxy: false,
    });
  }

  const ruleProviders: NonNullable<ShadowrocketClashSource['rule-providers']> = {};
  const ruleProviderMap = new Map<string, string>();
  let providerCounter = 0;

  normalizedModel.rules.forEach((rawRule) => {
    if (typeof rawRule !== 'object' || rawRule === null) return;
    const type = String(rawRule.type || '').toUpperCase();
    const val = typeof rawRule.value === 'string' ? rawRule.value : '';
    if (type !== 'RULE-SET' || !val || !/^https?:\/\//i.test(val)) return;
    const providerUrl = pinRemoteRuleUrl(val, { isChinaClient: options.isChinaClient });
    if (ruleProviderMap.has(providerUrl)) return;
    const providerName = `sr_rs_${providerCounter++}`;
    ruleProviderMap.set(providerUrl, providerName);
    ruleProviders[providerName] = {
      type: 'http',
      behavior: 'classical',
      url: providerUrl,
      format: 'text',
    };
  });

  const modelNodeIRs = resolveModelNodeIRs(normalizedModel, options);
  const clashLikeConfig: ShadowrocketClashSource = {
    proxies: modelNodeIRs as unknown as ClashProxy[],
    'proxy-groups': (normalizedModel.groups || [])
      .filter(
        (group) =>
          (Array.isArray(group.members) && group.members.length > 0) ||
          (Array.isArray(group.filters) && group.filters.length > 0),
      )
      .map((group) => ({
        name: group.name,
        type: String(group.type || 'select').toLowerCase(),
        proxies: Array.isArray(group.members) ? group.members : [],
        ...group.options,
      })),
    'rule-providers': ruleProviders,
    rules: normalizedModel.rules.map((rule) => {
      if (
        typeof rule === 'object' &&
        rule !== null &&
        String(rule.type || '').toUpperCase() === 'RULE-SET' &&
        typeof rule.value === 'string' &&
        rule.value
      ) {
        const providerUrl = pinRemoteRuleUrl(rule.value, { isChinaClient: options.isChinaClient });
        return {
          ...rule,
          value: ruleProviderMap.get(providerUrl) || providerUrl,
        };
      }
      return rule;
    }),
  };

  return renderShadowrocketConfigFromClash(clashLikeConfig, {
    ...options,
    managedConfigUrl: normalizedModel.settings?.managedConfigUrl || options.managedConfigUrl || '',
    interval: normalizedModel.settings?.interval || options.interval || 86400,
  });
}
