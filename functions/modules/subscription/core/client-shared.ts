import type {
  AdvancedBaseConfig,
  ClashProxy,
  CustomVisualRulesConfig,
  NodeIR,
  NodeIRBatchParseOptions,
  NormalizedCustomVisualRules,
  SmartPreset,
} from '@misub/core/types.js';
import type { BoundRequestContext, StorageAdapter } from '../../../types.js';
import {
  ensureNodeIR,
  isNodeIR,
  isValidMihomoClientFingerprint,
  nodeIRToClashProxy,
  parseUrlsToNodeIRs,
} from '@misub/core/ir';
import { urlsToClashProxies } from '@misub/core/protocols/url-to-clash.js';
import {
  deduplicateNamesCollisionFree,
  type EffectiveMultiSocksConfig,
  type MihomoSocksListener,
  type MultiSocksListen,
} from '@misub/core/domain/multi-socks.js';
import { cleanControlChars } from './name-utils.js';
import { sanitizeIniNodeName, quoteIniValue } from './name-utils-ini.js';
import { DEFAULT_TEST_URL, POLICY_GROUP_ICONS, QURE_ICON_REPO } from './constants-shared.js';
import {
  DEFAULT_RELAY_GROUP,
  DEFAULT_SELECT_GROUP,
  FINAL_FALLBACK_GROUP,
  pruneProxyGroups,
  RELAY_CHAIN_GROUP,
  RELAY_ENTRY_GROUP,
  type BuiltinRuleEntry,
  type ClashRuleProviderDefinition,
  type SingboxRuleSetDefinition,
} from '../templates/builtin-rules-provider.js';
import { buildVisualPolicyGroups, type VisualRulesOptions } from './visual-rules-builder.js';
import { normalizeAdvancedBaseConfig, normalizeCustomVisualRules } from '@misub/core/domain/visual-rules-catalog.js';
import type { SingboxDnsConfig, SubscriptionDnsPolicyEntry } from '../security/safe-dns.js';
import { cloneSnifferConfig } from './sniffing-config.js';
import type { RegionGroupNode, RegionPolicyGroup } from './region-groups.js';
import type { RegionOverrideRule, TemplateProxy, UnifiedTemplateModel } from '../templates/template-model.js';
import type { ShadowrocketSourceItem } from './shadowrocket-order.js';
import type { ShadowrocketRuleBundleEntry } from './shadowrocket-rule-bundle.js';
import {
  buildSingboxConfigEnvelope,
  buildSingboxOutbound,
  buildSingboxOutboundFromIR,
  type SingboxOutbound,
  type SingboxTlsConfig,
} from './exporters/singbox-exporter.js';
import { buildIniWireGuardSection, buildIniWireGuardSectionFromIR } from './exporters/surge-exporter.js';
import { buildQuanxProxyLine, buildQuanxProxyLineFromIR } from './exporters/quanx-exporter.js';

export {
  DEFAULT_TEST_URL,
  POLICY_GROUP_ICONS,
  QURE_ICON_REPO,
  sanitizeIniNodeName,
  quoteIniValue,
  buildSingboxConfigEnvelope,
  buildSingboxOutbound,
  buildSingboxOutboundFromIR,
  buildIniWireGuardSection,
  buildIniWireGuardSectionFromIR,
  buildQuanxProxyLine,
  buildQuanxProxyLineFromIR,
  type SingboxOutbound,
  type SingboxTlsConfig,
};

export interface BuiltinGeneratorOptions extends NodeIRBatchParseOptions {
  injectSmartGroups?: boolean;
  smartPreset?: SmartPreset | string;
  enableRelay?: boolean;
  customVisualRules?: Partial<CustomVisualRulesConfig> | Record<string, unknown> | null;
  advancedBaseConfig?: Partial<AdvancedBaseConfig> | Record<string, unknown> | null;
  userAgent?: string;
  hiddifyCompatible?: boolean;
  searchParams?: URLSearchParams;
  isMeta?: boolean;
  customDnsOverride?: string;
  dnsMode?: string;
  subscriptionDnsPolicies?: SubscriptionDnsPolicyEntry[];
  managedConfigUrl?: string;
  interval?: number;
  fileName?: string;
  isChinaClient?: boolean;
  regionOverrides?: RegionOverrideRule[] | Record<string, unknown>;
  sources?: ShadowrocketSourceItem[];
  preferredProxyKeys?: string[];
  compactNames?: boolean;
  ruleBundle?: ShadowrocketRuleBundleEntry[] | null;
  multiSocks?: EffectiveMultiSocksConfig | null;
  preferMrsRules?: boolean;
  storageAdapter?: StorageAdapter | null;
  waitUntil?: BoundRequestContext['waitUntil'] | null;
  [key: string]: unknown;
}

export const CLASH_YAML_DUMP_OPTIONS = Object.freeze({
  indent: 2,
  lineWidth: -1,
  noRefs: true,
  quotingType: '"' as const,
  forceQuotes: false,
});

export const SINGBOX_LOCAL_ROUTE_RULES = Object.freeze([
  { ip_cidr: ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'], outbound: 'DIRECT' },
  { domain_suffix: ['localhost'], outbound: 'DIRECT' },
]);

const AUTO_GROUP_TYPES = new Set(['url-test', 'fallback', 'load-balance', 'urltest']);
const DIRECT_POLICY_TOKENS = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * 解析换行分隔的节点 URL 列表
 */
export function parseNodeUrlLines(
  nodeList: string,
  { stripControl = true }: { stripControl?: boolean } = {},
): string[] {
  const raw = stripControl ? cleanControlChars(nodeList) : String(nodeList || '');
  return String(raw || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

/**
 * 解析统一模板模型中的标准 NodeIR[]（若模型未内联代理则回退解析 options.nodeList）
 */
export function resolveModelNodeIRs(
  normalizedModel: UnifiedTemplateModel,
  options: { nodeList?: string; [key: string]: unknown } = {},
): NodeIR[] {
  if (Array.isArray(normalizedModel.proxies) && normalizedModel.proxies.length > 0) {
    return normalizedModel.proxies
      .map((proxy) => ensureNodeIR(proxy))
      .filter((ir): ir is NodeIR => ir !== null);
  }
  const nodeList = typeof options.nodeList === 'string' ? options.nodeList : '';
  return parseUrlsToNodeIRs(parseNodeUrlLines(nodeList, { stripControl: false }));
}

/**
 * 解析统一模板模型中的 Clash 兼容代理列表（兼容旧调用方）
 */
export function resolveModelProxies(
  normalizedModel: UnifiedTemplateModel,
  options: { nodeList?: string; [key: string]: unknown } = {},
): TemplateProxy[] {
  if (Array.isArray(normalizedModel.proxies) && normalizedModel.proxies.length > 0) {
    return normalizedModel.proxies;
  }
  const nodeList = typeof options.nodeList === 'string' ? options.nodeList : '';
  return urlsToClashProxies(parseNodeUrlLines(nodeList, { stripControl: false })) as TemplateProxy[];
}

/**
 * 原地为代理数组生成唯一名称
 */
export function deduplicateProxyNames<T extends { name?: string }>(proxies: T[]): void {
  deduplicateNamesCollisionFree(proxies);
}

/**
 * 移除仅供内部分组使用的 metadata 字段
 */
export function stripInternalProxyFields<T extends Record<string, unknown>>(proxies: T[]): Array<Omit<T, 'metadata'>> {
  return (Array.isArray(proxies) ? proxies : []).map((proxy) => {
    if (!proxy || typeof proxy !== 'object' || !('metadata' in proxy)) return proxy;
    const { metadata: _metadata, ...publicProxy } = proxy;
    return publicProxy;
  });
}

/**
 * 清理 Clash/Mihomo 输出节点：通过权威 nodeIRToClashProxy 规范化节点并剔除内部字段与无效指纹
 */
export function sanitizeClashProxiesForOutput<T extends Record<string, unknown>>(
  proxies: T[],
  { stripEchFingerprintConflict = true }: { stripEchFingerprintConflict?: boolean } = {},
): Array<Record<string, unknown>> {
  return (Array.isArray(proxies) ? proxies : []).map((proxy) => {
    if (!proxy || typeof proxy !== 'object') return proxy;

    if (isNodeIR(proxy)) {
      const exported = nodeIRToClashProxy(proxy, {
        stripMetadata: true,
        stripEchFingerprintConflict,
        validateClientFingerprint: true,
      });
      if (exported) return exported;
    }

    const ir = ensureNodeIR(proxy);
    if (ir) {
      const exported = nodeIRToClashProxy(ir, {
        stripMetadata: true,
        stripEchFingerprintConflict,
        validateClientFingerprint: true,
      });
      if (exported) {
        // 保留自定义 YAML 代理可能附带但未纳入 NodeIR 的透传字段（如自定义实验属性）
        const { metadata: _meta, 'preshared-key': _legacyPsk, presharedKey: _camelPsk, 'local-address': _la, ...rawRest } =
          proxy;
        const merged: Record<string, unknown> = { ...rawRest, ...exported };
        if (stripEchFingerprintConflict && asRecord(merged['ech-opts'])?.enable) {
          delete merged['client-fingerprint'];
          delete merged.clientFingerprint;
        }
        if (
          merged['client-fingerprint'] !== undefined &&
          !isValidMihomoClientFingerprint(merged['client-fingerprint'])
        ) {
          delete merged['client-fingerprint'];
        }
        if (merged.clientFingerprint !== undefined && !isValidMihomoClientFingerprint(merged.clientFingerprint)) {
          delete merged.clientFingerprint;
        }
        return merged;
      }
    }

    const { metadata: _metadata, ...rest } = proxy;
    const next: Record<string, unknown> = { ...rest };
    const echOpts = asRecord(next['ech-opts']) || asRecord(next.echOpts);
    const hasEchConflict = Boolean(stripEchFingerprintConflict && echOpts?.enable);
    if (hasEchConflict) {
      delete next['client-fingerprint'];
      delete next.clientFingerprint;
    } else {
      const rawFp = next['client-fingerprint'] ?? next.clientFingerprint;
      if (rawFp !== undefined && !isValidMihomoClientFingerprint(rawFp)) {
        delete next['client-fingerprint'];
        delete next.clientFingerprint;
      }
    }
    return next;
  });
}

/**
 * 过滤自动测速/负载均衡策略组中不允许出现的直连/拒绝策略
 */
export function filterAutoGroupMembers(type: string, members: unknown): string[] {
  const list = Array.isArray(members) ? members.filter((m): m is string => typeof m === 'string' && Boolean(m)) : [];
  if (!AUTO_GROUP_TYPES.has(String(type || '').toLowerCase())) {
    return list;
  }
  return list.filter((member) => !DIRECT_POLICY_TOKENS.has(String(member).toUpperCase()));
}

export interface ResolveBuiltinPolicyGroupsOptions extends VisualRulesOptions {}

export interface ResolveBuiltinPolicyGroupsResult {
  smartPreset: string;
  isRelay: boolean;
  customVisualRules: NormalizedCustomVisualRules;
  advancedBaseConfig: AdvancedBaseConfig;
  proxyGroups: RegionPolicyGroup[];
}

/**
 * 统一解析内置策略组拓扑（基于 smartPreset + customVisualRules 构建）
 */
export function resolveBuiltinPolicyGroups(
  proxies: RegionGroupNode[],
  options: ResolveBuiltinPolicyGroupsOptions & {
    advancedBaseConfig?: Partial<AdvancedBaseConfig> | Record<string, unknown> | null;
  } = {},
): ResolveBuiltinPolicyGroupsResult {
  const rawPreset = String(options.smartPreset || 'balanced')
    .trim()
    .toLowerCase();
  const smartPreset =
    rawPreset === 'minimal' || rawPreset === 'balanced' || rawPreset === 'full' ? rawPreset : 'balanced';
  const isRelay = Boolean(options.enableRelay);
  const customVisualRules = normalizeCustomVisualRules(options.customVisualRules, { smartPreset });
  const advancedBaseConfig = normalizeAdvancedBaseConfig(options.advancedBaseConfig);
  const proxyGroups = buildVisualPolicyGroups(proxies, {
    ...options,
    smartPreset,
    enableRelay: isRelay,
    customVisualRules,
  });

  return { smartPreset, isRelay, customVisualRules, advancedBaseConfig, proxyGroups };
}

/**
 * 为 Loon / Surge INI 渲染注入 RELAY 链式代理「🔗 中转节点 + 落地节点」分组对
 */
export function applyIniRelayGroupPair(groups: RegionPolicyGroup[], proxies: RegionGroupNode[]): RegionPolicyGroup[] {
  const nextGroups = groups.map((group) =>
    group.name === RELAY_CHAIN_GROUP ? { ...group, type: 'relay', proxies: [RELAY_ENTRY_GROUP, '落地节点'] } : group,
  );
  if (!nextGroups.some((group) => group.name === '落地节点')) {
    const proxyNames = proxies.map((proxy) => proxy.name);
    const entryIndex = nextGroups.findIndex((group) => group.name === RELAY_ENTRY_GROUP);
    const insertAt = entryIndex >= 0 ? entryIndex + 1 : nextGroups.length;
    nextGroups.splice(insertAt, 0, {
      name: '落地节点',
      type: 'select',
      proxies: ['♻️ 自动选择', '👋 手动切换', 'DIRECT', ...proxyNames],
    });
  }
  return pruneProxyGroups(nextGroups, proxies);
}

/**
 * 为 Clash/Mihomo 与 Sing-Box 展开链式代理落地副本
 */
export function materializeRelayChainNodes<T extends Record<string, unknown>>({
  nameKey,
  linkKey,
  linkTarget = RELAY_ENTRY_GROUP,
  publicItems,
  proxyGroups,
  allProxiesForPrune,
}: {
  nameKey: string;
  linkKey: string;
  linkTarget?: string;
  publicItems: T[];
  proxyGroups: RegionPolicyGroup[];
  allProxiesForPrune: RegionGroupNode[];
}): { items: T[]; proxyGroups: RegionPolicyGroup[] } {
  const chainItems = publicItems.map((item) => ({
    ...item,
    [nameKey]: `${RELAY_CHAIN_GROUP} - ${String(item[nameKey] || '')}`,
    [linkKey]: linkTarget,
  }));
  const chainNames = chainItems.map((item) => String(item[nameKey] || ''));

  const nextProxyGroups = proxyGroups
    .map((group) => (group.name === RELAY_CHAIN_GROUP ? { ...group, type: 'select', proxies: chainNames } : group))
    .filter(Boolean);

  const pruneCandidates: RegionGroupNode[] = [
    ...allProxiesForPrune,
    ...chainItems.map((item) => ({ ...item, name: String(item[nameKey] || '') })),
  ];

  return {
    items: [...publicItems, ...chainItems],
    proxyGroups: pruneProxyGroups(nextProxyGroups, pruneCandidates),
  };
}

export interface IniProxyGroupLike {
  name: string;
  type?: string;
  members?: string[];
  proxies?: string[];
  filters?: string[];
  options?: {
    url?: unknown;
    interval?: unknown;
    tolerance?: unknown;
    [key: string]: unknown;
  };
}

/**
 * 格式化 Loon / Surge INI `[Proxy Group]` 行
 */
export function formatIniProxyGroupLine(
  group: IniProxyGroupLike,
  {
    iconMap = null,
    fallbackEmptyDirect = false,
    includeFilters = false,
    useMembersField = false,
  }: {
    iconMap?: Readonly<Record<string, string>> | null;
    fallbackEmptyDirect?: boolean;
    includeFilters?: boolean;
    useMembersField?: boolean;
  } = {},
): string {
  const rawType = String(group.type || 'select').toLowerCase();
  let type = 'select';
  if (rawType === 'url-test') type = 'url-test';
  else if (rawType === 'fallback') type = 'fallback';
  else if (rawType === 'relay') type = 'relay';
  else if (rawType === 'load-balance') type = 'load-balance';

  const rawMembers = useMembersField ? group.members : group.proxies;
  const filtered = useMembersField
    ? filterAutoGroupMembers(type, rawMembers)
    : Array.isArray(rawMembers)
      ? rawMembers.filter(Boolean)
      : [];
  const members =
    fallbackEmptyDirect && filtered.length === 0 ? ['DIRECT'] : filtered.length > 0 ? filtered : [];
  const extras = [...members];

  if (includeFilters && Array.isArray(group.filters) && group.filters.length > 0) {
    extras.push(`filter=${group.filters.join('|')}`);
  }

  if (type === 'url-test' || type === 'fallback') {
    extras.push(`url=${group.options?.url || DEFAULT_TEST_URL}`);
    extras.push(`interval=${group.options?.interval || 300}`);
    if (type === 'url-test') {
      extras.push(`tolerance=${group.options?.tolerance || 50}`);
    }
  }

  const iconUrl = iconMap?.[group.name];
  if (iconUrl) {
    extras.push(`img-url=${iconUrl}`);
  }

  return `${group.name} = ${type}, ${extras.join(', ')}`;
}

/**
 * 构建完整 Clash/Mihomo 顶层配置对象
 */
export function createBaseClashConfig({
  dns,
  proxies,
  proxyGroups,
  ruleProviders,
  rules,
  managedConfigUrl = '',
  extraTopLevel = {},
}: {
  dns: Record<string, unknown>;
  proxies: Array<Record<string, unknown>>;
  proxyGroups: Array<Record<string, unknown>>;
  ruleProviders?: Record<string, Record<string, unknown>>;
  rules: Array<BuiltinRuleEntry | string>;
  managedConfigUrl?: string;
  extraTopLevel?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    'mixed-port': 7890,
    'allow-lan': false,
    'bind-address': '127.0.0.1',
    ipv6: false,
    mode: 'rule',
    'log-level': 'info',
    'unified-delay': true,
    'tcp-concurrent': true,
    'find-process-mode': 'strict',
    'geodata-mode': true,
    'geodata-loader': 'memconservative',
    'geo-auto-update': true,
    'geo-update-interval': 24,
    ...extraTopLevel,
    sniffer: cloneSnifferConfig(),
    dns,
    proxies,
    'proxy-groups': proxyGroups,
    ...(ruleProviders && Object.keys(ruleProviders).length > 0 ? { 'rule-providers': ruleProviders } : {}),
    rules,
    profile: {
      'store-selected': true,
      'store-fake-ip': true,
      'subscription-url': managedConfigUrl || '',
    },
  };
}

/**
 * 构建纯多端口 SOCKS5 极简减重配置（移除远程规则集、嗅探与后台自动测速轮询）
 */
export function buildLiteMultiSocksClashConfig({
  proxies,
  listeners,
  listen = '127.0.0.1',
  clashApiFields = { 'external-controller': '127.0.0.1:9090' },
  managedConfigUrl = '',
}: {
  proxies: Array<Record<string, unknown>>;
  listeners: MihomoSocksListener[];
  listen?: MultiSocksListen;
  clashApiFields?: Record<string, unknown>;
  managedConfigUrl?: string;
}): Record<string, unknown> {
  const sanitizedProxies = sanitizeClashProxiesForOutput(proxies);
  const proxyNames = sanitizedProxies
    .map((proxy) => (typeof proxy.name === 'string' ? proxy.name : ''))
    .filter(Boolean);
  const allowLan = listen === '0.0.0.0';

  return {
    'mixed-port': 7890,
    'allow-lan': allowLan,
    'bind-address': allowLan ? '*' : '127.0.0.1',
    ipv6: false,
    mode: 'rule',
    'log-level': 'warning',
    'unified-delay': true,
    'tcp-concurrent': true,
    'find-process-mode': 'off',
    ...clashApiFields,
    dns: {
      enable: true,
      ipv6: false,
      'cache-algorithm': 'arc',
      'enhanced-mode': 'fake-ip',
      'fake-ip-range': '198.18.0.1/16',
      'default-nameserver': ['223.5.5.5', '119.29.29.29'],
      'proxy-server-nameserver': ['https://223.5.5.5/dns-query', 'https://120.53.53.53/dns-query'],
      nameserver: ['https://223.5.5.5/dns-query', 'https://120.53.53.53/dns-query'],
    },
    proxies: sanitizedProxies,
    'proxy-groups': [
      {
        name: DEFAULT_SELECT_GROUP,
        type: 'select',
        proxies: ['DIRECT', ...proxyNames],
      },
    ],
    rules: ['MATCH,DIRECT'],
    profile: {
      'store-selected': true,
      'store-fake-ip': true,
      'subscription-url': managedConfigUrl || '',
    },
    ...(listeners.length > 0 ? { listeners } : {}),
  };
}
