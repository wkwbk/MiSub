/**
 * 节点统一转换管道
 * 支持：正则过滤、正则重命名、模板重命名、智能去重、排序
 */

import type { NodeRecord, OperatorSortKey, RegexRuleItem, RegexRuleObject } from '../types.js';
import { extractNodeRegion, getRegionEmoji, parseNodeInfo, REGION_KEYWORDS } from '../node/geo-utils.js';
import { extractNodeMetadata } from '../node/metadata-extractor.js';
import { utf8ToBase64 as base64EncodeUtf8 } from '../utils/base64.js';
import { isV2raynUrl, renameV2raynNodeUrl } from '../protocols/v2rayn-utils.js';
import { isSafeUserRegexPattern } from '../utils/regex-safety.js';
import { evaluateDslExpression, renderDslTemplate } from './expression-dsl.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

// ============ 默认配置 ============

const DEFAULT_SORT_KEYS: OperatorSortKey[] = [
  {
    key: 'region',
    order: 'asc',
    customOrder: ['香港', '台湾', '日本', '新加坡', '美国', '韩国', '英国', '德国', '法国', '加拿大'],
  },
  {
    key: 'protocol',
    order: 'asc',
    customOrder: ['vless', 'trojan', 'vmess', 'hysteria2', 'ss', 'ssr', 'anytls'],
  },
  { key: 'name', order: 'asc' },
];

const REGION_CODE_TO_ZH = buildRegionCodeToZhMap();
const REGION_ZH_TO_CODE = buildZhToCodeMap();
const warnedRegexRules = new Set<string>();
const VIRTUAL_INFO_NODE_UUID = '00000000-0000-0000-0000-000000000000';

function warnInvalidRegex(rule: Partial<RegexRuleObject>, error: unknown) {
  const key = `${rule.pattern || ''}|${rule.flags || ''}`;
  if (warnedRegexRules.has(key)) return;
  warnedRegexRules.add(key);
  console.warn('[NodeTransform] Invalid rename regex:', {
    pattern: rule.pattern,
    flags: rule.flags,
    error: error instanceof Error ? error.message : String(error),
  });
}

// ============ 工具函数 ============

/**
 * 归一化协议名称，将别名统一为标准名
 */
function normalizeProtocol(proto: unknown): string {
  const p = String(proto || 'unknown').toLowerCase();
  if (p === 'hy' || p === 'hy2' || p === 'hysteria') return 'hysteria2';
  return p;
}

// ============ 节点解析 ============

function stripLeadingEmoji(name: string): string {
  return String(name || '')
    .replace(/^[\uD83C][\uDDE6-\uDDFF][\uD83C][\uDDE6-\uDDFF]\s*/g, '')
    .trim();
}

// ============ 配置标准化 ============

interface NormalizedTransformConfig {
  enabled: boolean;
  enableEmoji: boolean;
  filter: {
    include: { enabled: boolean; rules: RegexRuleItem[] };
    exclude: { enabled: boolean; rules: RegexRuleItem[] };
    protocols: { enabled: boolean; values: string[] };
    regions: { enabled: boolean; values: string[] };
    script: { enabled: boolean; expression: string };
    useless: { enabled: boolean };
  };
  rename: {
    regex: { enabled: boolean; rules: RegexRuleItem[] };
    script: { enabled: boolean; expression: string };
    template: {
      enabled: boolean;
      template: string;
      indexStart: number;
      indexPad: number;
      indexScope: string;
      regionAlias: Record<string, string>;
      protocolAlias: Record<string, string>;
    };
  };
  dedup: {
    enabled: boolean;
    mode: 'url' | 'serverPort';
    includeProtocol: boolean;
    prefer: { protocolOrder: string[] };
  };
  sort: {
    enabled: boolean;
    nameIgnoreEmoji: boolean;
    keys: OperatorSortKey[];
  };
}

function toRuleList(raw: unknown): RegexRuleItem[] {
  return Array.isArray(raw) ? (raw as RegexRuleItem[]) : [];
}

function toAliasMap(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const map: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') map[k] = v;
  }
  return map;
}

function normalizeConfig(cfg: unknown): NormalizedTransformConfig {
  const config = isRecord(cfg) ? cfg : {};
  const filter = isRecord(config.filter) ? config.filter : {};
  const includeCfg = isRecord(filter.include) ? filter.include : {};
  const excludeCfg = isRecord(filter.exclude) ? filter.exclude : {};
  const protocolsCfg = isRecord(filter.protocols) ? filter.protocols : {};
  const regionsCfg = isRecord(filter.regions) ? filter.regions : {};
  const filterScriptCfg = isRecord(filter.script) ? filter.script : {};
  const uselessCfg = isRecord(filter.useless) ? filter.useless : {};

  const rename = isRecord(config.rename) ? config.rename : {};
  const regex = isRecord(rename.regex) ? rename.regex : {};
  const renameScript = isRecord(rename.script) ? rename.script : {};
  const template = isRecord(rename.template) ? rename.template : {};
  const dedup = isRecord(config.dedup) ? config.dedup : {};
  const dedupPrefer = isRecord(dedup.prefer) ? dedup.prefer : {};
  const sort = isRecord(config.sort) ? config.sort : {};

  return {
    enabled: Boolean(config.enabled),
    enableEmoji: config.enableEmoji !== false,
    filter: {
      include: {
        enabled: Boolean(includeCfg.enabled),
        rules: toRuleList(includeCfg.rules),
      },
      exclude: {
        enabled: Boolean(excludeCfg.enabled),
        rules: toRuleList(excludeCfg.rules),
      },
      protocols: {
        enabled: Boolean(protocolsCfg.enabled),
        values: Array.isArray(protocolsCfg.values)
          ? protocolsCfg.values.map((value) => normalizeProtocol(value)).filter(Boolean)
          : [],
      },
      regions: {
        enabled: Boolean(regionsCfg.enabled),
        values: Array.isArray(regionsCfg.values)
          ? regionsCfg.values.map((value) => toRegionZh(value)).filter(Boolean)
          : [],
      },
      script: {
        enabled: Boolean(filterScriptCfg.enabled),
        expression: String(filterScriptCfg.expression || '').trim(),
      },
      useless: {
        enabled: Boolean(uselessCfg.enabled),
      },
    },
    rename: {
      regex: {
        enabled: Boolean(regex.enabled),
        rules: toRuleList(regex.rules),
      },
      script: {
        enabled: Boolean(renameScript.enabled),
        expression: String(renameScript.expression || '').trim(),
      },
      template: {
        enabled: Boolean(template.enabled),
        template: typeof template.template === 'string' && template.template ? template.template : '{emoji}{region}-{protocol}-{index}',
        indexStart: typeof template.indexStart === 'number' && Number.isFinite(template.indexStart) ? template.indexStart : 1,
        indexPad: typeof template.indexPad === 'number' && Number.isFinite(template.indexPad) ? template.indexPad : 2,
        indexScope: typeof template.indexScope === 'string' && template.indexScope ? template.indexScope : 'regionProtocol',
        regionAlias: toAliasMap(template.regionAlias),
        protocolAlias: toAliasMap(template.protocolAlias),
      },
    },
    dedup: {
      enabled: Boolean(dedup.enabled),
      mode: dedup.mode === 'url' ? 'url' : 'serverPort',
      includeProtocol: Boolean(dedup.includeProtocol),
      prefer: {
        protocolOrder: Array.isArray(dedupPrefer.protocolOrder)
          ? dedupPrefer.protocolOrder.map((s) => String(s).toLowerCase())
          : [],
      },
    },
    sort: {
      enabled: Boolean(sort.enabled),
      nameIgnoreEmoji: sort.nameIgnoreEmoji !== false,
      keys: Array.isArray(sort.keys) && sort.keys.length > 0 ? (sort.keys as OperatorSortKey[]) : DEFAULT_SORT_KEYS,
    },
  };
}

// ============ 转换函数 ============

export function matchesRegexRules(name: string, rules: RegexRuleItem[]): boolean {
  const value = String(name || '');
  for (const rule of rules) {
    if (!rule) continue;

    // 兼容规则既可以是对象 {pattern: "...", flags: "..."} 也可以是纯字符串
    const pattern = typeof rule === 'string' ? rule : rule.pattern;
    const flags = typeof rule === 'string' ? 'i' : rule.flags || 'i';

    if (!pattern) continue;
    if (!isSafeUserRegexPattern(pattern, 512)) {
      warnInvalidRegex(typeof rule === 'string' ? { pattern: rule } : rule, new Error('Unsafe regex pattern'));
      continue;
    }

    try {
      const re = new RegExp(pattern, flags);
      if (re.test(value)) return true;
    } catch (error) {
      warnInvalidRegex(typeof rule === 'string' ? { pattern: rule } : rule, error);
    }
  }
  return false;
}

export function ensureRegionInfo(record: NodeRecord, enableEmoji = false): NodeRecord {
  if (record.regionZh) return record;

  // 优先基于当前节点名重新识别地区（避免正则重命名后仍被旧 metadata.region 短路）
  let regionZh = record.metadata?.regionZh || extractNodeRegion(record.name);
  let regionCode = record.metadata?.regionCode || '';

  if (regionZh === '其他' && record.server) {
    regionZh = extractNodeRegion(record.server);
  }

  if (!regionCode) {
    regionCode = toRegionCode(regionZh);
  }

  const emoji = enableEmoji ? getRegionEmoji(regionZh) : '';
  return { ...record, region: regionCode, regionZh, emoji };
}

function isUselessNode(record: NodeRecord): boolean {
  const name = String(record?.name || '').trim();
  const protocol = normalizeProtocol(record?.protocol);
  const server = String(record?.server || '')
    .trim()
    .toLowerCase();

  const isVirtualInfoNode =
    protocol === 'trojan' &&
    server === '127.0.0.1' &&
    Number(record?.port) === 443 &&
    String(record?.url || '').includes(`trojan://${VIRTUAL_INFO_NODE_UUID}@127.0.0.1:443#`) &&
    /(?:流量剩余|到期时间|您的订阅已到期)/.test(name);

  if (isVirtualInfoNode) return false;

  if (!name) return true;

  if (
    protocol === 'trojan' &&
    server === '127.0.0.1' &&
    /(?:流量剩余|剩余流量|订阅已失效|订阅已到期|已过期|到期提醒|到期时间|套餐到期|过期时间)/i.test(name)
  ) {
    return true;
  }

  return /(?:流量剩余|剩余流量|已用流量|总流量|套餐到期|到期时间|过期时间|订阅已失效|订阅已到期|已过期|官网|群组|频道|联系客服|测试节点|回车更新|点击订阅|剩余套餐|订阅信息)/i.test(
    name,
  );
}

/**
 * [核心引擎] 将新名称写回不同协议的节点 URL
 * 支持 VMess (JSON-Base64)、VLESS/Trojan/SS (Fragment)
 */
export function setNodeName(url: string, protocol: string, newName: string): string {
  if (!url || !newName) return url;
  const proto = String(protocol || '').toLowerCase();

  try {
    // 按 URL 本身判断 v2rayn 格式：record.protocol 可能已被 parseNodeInfo 改写为内层协议
    if (proto === 'v2rayn' || isV2raynUrl(url)) {
      return renameV2raynNodeUrl(url, newName);
    }

    if (proto === 'vmess') {
      let base64Part = url.replace('vmess://', '');
      // 处理 URL-Safe Base64
      let safeBody = base64Part.replace(/-/g, '+').replace(/_/g, '/');
      while (safeBody.length % 4) safeBody += '=';

      const decoded = new TextDecoder().decode(Uint8Array.from(atob(safeBody), (c) => c.charCodeAt(0)));
      const config = JSON.parse(decoded);
      config.ps = newName;

      // 重新编码为标准 Base64 (非 URL-Safe 以保持最大兼容性)
      const newJson = JSON.stringify(config);
      const newBase64 = base64EncodeUtf8(newJson);
      return 'vmess://' + newBase64;
    } else {
      // 处理 # 后缀即可
      const hashIndex = url.lastIndexOf('#');
      const baseUrl = hashIndex !== -1 ? url.substring(0, hashIndex) : url;
      return baseUrl + '#' + encodeURIComponent(newName);
    }
  } catch (e) {
    console.warn('[NodeUtils] setNodeName failed:', e);
    return url;
  }
}

export function applyRegexRename(
  name: string,
  rules: RegexRuleItem[],
  record: NodeRecord | null = null,
): string {
  let result = String(name || '');
  if (!Array.isArray(rules)) return result;

  const regexGroups: Record<string, string> = record?.regexGroups || {};

  for (const rule of rules) {
    if (!rule) continue;

    // 兼容规则既可以是对象 {pattern: "...", flags: "...", replacement: "..."} 也可以是纯字符串
    const pattern = typeof rule === 'string' ? rule : rule.pattern;
    const replacement = typeof rule === 'string' ? '' : rule.replacement || '';
    const flags = typeof rule === 'string' ? 'gi' : rule.flags || 'gi';

    if (!pattern) continue;
    if (!isSafeUserRegexPattern(pattern, 512)) {
      warnInvalidRegex(typeof rule === 'string' ? { pattern: rule } : rule, new Error('Unsafe regex pattern'));
      continue;
    }

    try {
      const re = new RegExp(pattern, flags);

      // 提取捕获组：只对第一次匹配到的内容进行组提取
      const matchMatch = String(result).match(new RegExp(pattern, flags.replace(/g/g, '')));
      if (matchMatch) {
        // 索引组
        matchMatch.forEach((val, i) => {
          if (i > 0) regexGroups[i] = val || '';
        });
        // 命名组
        if (matchMatch.groups) {
          for (const [gName, gVal] of Object.entries(matchMatch.groups)) {
            regexGroups[gName] = gVal || '';
          }
        }
      }

      result = result.replace(re, replacement);
    } catch (error) {
      warnInvalidRegex(typeof rule === 'string' ? { pattern: rule } : rule, error);
    }
  }

  if (record) {
    record.regexGroups = regexGroups;
  }

  return result.trim();
}

function safeRegionAlias(regionValue: string): string {
  const region = toRegionZh(regionValue);
  const aliases: Record<string, string> = {
    香港: 'HK',
    台湾: 'TW',
    日本: 'JP',
    新加坡: 'SG',
    美国: 'US',
    韩国: 'KR',
    英国: 'UK',
  };
  return aliases[region] || toRegionCode(region);
}

function safeProtocolAlias(protocolValue: string): string {
  const protocol = normalizeProtocol(protocolValue);
  const aliases: Record<string, string> = {
    hysteria2: 'hy2',
    shadowsocks: 'ss',
  };
  return aliases[protocol] || protocol;
}

function buildDslContext(record: NodeRecord): Record<string, unknown> {
  return {
    name: record.name,
    originalName: record.originalName,
    protocol: record.protocol,
    region: record.region,
    regionZh: record.regionZh,
    emoji: record.emoji,
    server: record.server,
    port: record.port,
    index: record.index ?? '',
    subName: typeof record.subName === 'string' ? record.subName : '',
    regionAlias: safeRegionAlias(record.regionZh || record.region),
    protocolAlias: safeProtocolAlias(record.protocol),
  };
}

function applyScriptRename(record: NodeRecord, expression: string): string {
  if (!expression) return record.name;
  try {
    const result = renderDslTemplate(
      String(expression).includes('{') ? expression : `{${expression}}`,
      buildDslContext(record),
    );
    return String(result ?? '').trim() || record.name;
  } catch (error) {
    console.warn('[NodeTransform] Invalid rename DSL expression:', error instanceof Error ? error.message : String(error));
    return record.name;
  }
}

function evaluateScriptExpression(record: NodeRecord, expression: string): boolean {
  if (!expression) return true;
  try {
    return evaluateDslExpression(expression, buildDslContext(record));
  } catch (error) {
    console.warn('[NodeTransform] Invalid filter DSL expression:', error instanceof Error ? error.message : String(error));
    return true;
  }
}

function makeDedupKey(record: NodeRecord, cfg: NormalizedTransformConfig): string {
  const server = String(record.server || '')
    .trim()
    .toLowerCase();
  const port = String(record.port || '').trim();
  if (!server || !port) return '';
  const base = `${server}:${port}`;
  return cfg.dedup.includeProtocol ? `${record.protocol}|${base}` : base;
}

function choosePreferred(existing: NodeRecord | undefined, candidate: NodeRecord, protocolOrder: string[]): NodeRecord {
  if (!existing) return candidate;
  if (!protocolOrder?.length) return existing;
  const rank = (p: string) => {
    const idx = protocolOrder.indexOf(String(p || '').toLowerCase());
    return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
  };
  return rank(candidate.protocol) < rank(existing.protocol) ? candidate : existing;
}

function buildRegionCodeToZhMap(): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [zhName, keywords] of Object.entries(REGION_KEYWORDS || {})) {
    if (!Array.isArray(keywords)) continue;
    for (const keyword of keywords) {
      const code = String(keyword || '').trim();
      if (/^[A-Za-z]{2,3}$/.test(code)) {
        const upper = code.toUpperCase();
        if (!map[upper]) map[upper] = zhName;
      }
    }
  }
  if (map['GB'] && !map['UK']) map['UK'] = map['GB'];
  return map;
}

/**
 * 构建中文地区名到地区代码的映射
 * 例如: { '美国': 'US', '香港': 'HK' }
 */
function buildZhToCodeMap(): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [zhName, keywords] of Object.entries(REGION_KEYWORDS || {})) {
    if (!Array.isArray(keywords)) continue;
    // 取第一个符合地区代码格式的关键词作为该地区的代码
    for (const keyword of keywords) {
      const code = String(keyword || '').trim();
      if (/^[A-Za-z]{2,3}$/.test(code)) {
        map[zhName] = code.toUpperCase();
        break;
      }
    }
  }
  return map;
}

/**
 * 将中文地区名转换为地区代码
 */
function toRegionCode(zhRegion: unknown): string {
  const region = String(zhRegion || '').trim();
  if (!region) return '';
  // 如果已经是地区代码格式，直接返回大写
  if (/^[A-Za-z]{2,3}$/.test(region)) return region.toUpperCase();
  // 从映射表中查找
  return REGION_ZH_TO_CODE[region] || region;
}

function toRegionZh(value: unknown): string {
  const region = String(value || '').trim();
  if (!region) return '';
  if (/[\u4e00-\u9fa5]/.test(region)) return region;
  const upper = region.toUpperCase();
  return REGION_CODE_TO_ZH[upper] || region;
}

function applyModifier(key: string, value: unknown, modifier: string, record?: NodeRecord | null): string {
  const val = value == null ? '' : String(value);
  switch (modifier) {
    case 'UPPER':
      return val.toUpperCase();
    case 'lower':
      return val.toLowerCase();
    case 'Title':
      return val.charAt(0).toUpperCase() + val.slice(1);
    case 'zh':
      // 对于 region:zh，直接返回 regionZh（中文地区名）
      if (key === 'region' && record && record.regionZh) {
        return record.regionZh;
      }
      return key === 'region' ? toRegionZh(val) : val;
    default:
      // 如果修饰符是数字且 key 是 index，进行补零
      if (key === 'index' && /^\d+$/.test(modifier)) {
        return String(value).padStart(parseInt(modifier), '0');
      }
      return val;
  }
}

export function renderTemplate(
  template: string,
  vars: Record<string, unknown>,
  record?: NodeRecord | null,
): string {
  return String(template || '')
    .replace(/\{([a-zA-Z0-9_]+)(?::([a-zA-Z0-9]+))?\}/g, (_, key: string, modifier?: string) => {
      let v: unknown;

      // 优先处理内置变量
      if (Object.prototype.hasOwnProperty.call(vars, key)) {
        v = vars[key];
      }
      // 其次处理正则捕获组变量 {g1}, {g2}, {g_name}
      else if (key.startsWith('g') && record?.regexGroups) {
        const gKey = key.slice(1); // 提取 1, 2, 或 _name
        const gKeyValid = gKey.startsWith('_') ? gKey.slice(1) : gKey;
        v = record.regexGroups[gKeyValid];
      }

      if (v === undefined) return '';

      if (modifier) v = applyModifier(key, v, modifier, record);
      return v == null ? '' : String(v);
    })
    .trim();
}

function padIndex(n: number, width: number): string {
  return width > 0 ? String(n).padStart(width, '0') : String(n);
}

function getIndexGroupKey(record: NodeRecord, scope: string): string {
  switch (scope) {
    case 'region':
      return `r:${record.region}`;
    case 'protocol':
      return `p:${record.protocol}`;
    case 'regionProtocol':
      return `rp:${record.region}|${record.protocol}`;
    default:
      return 'global';
  }
}

export function makeComparator(sortCfg: {
  keys?: OperatorSortKey[];
  nameIgnoreEmoji?: boolean;
}): (ra: NodeRecord, rb: NodeRecord) => number {
  const keys = sortCfg.keys || [];
  const nameIgnoreEmoji = sortCfg.nameIgnoreEmoji !== false;

  // 预先构建 customOrder 索引 Map，将 O(n) 查找优化为 O(1)
  const customOrderMaps = keys.map((k) => {
    if (k?.key === 'regex') return null;
    let orderList = k?.customOrder;
    if (!Array.isArray(orderList) || orderList.length === 0) {
      if (k?.key === 'region') {
        orderList = ['香港', '台湾', '日本', '新加坡', '美国', '韩国', '英国', '德国', '法国', '加拿大'];
      } else if (k?.key === 'protocol') {
        orderList = ['vless', 'trojan', 'vmess', 'hysteria2', 'ss', 'ssr', 'anytls'];
      }
    }
    if (!Array.isArray(orderList)) return null;
    const map = new Map<string, number>();
    orderList.forEach((v, i) => map.set(String(v), i));
    return map;
  });

  // 预先编译正则置顶规则列表，避免每次比较重复创建 RegExp
  const customRegexLists: Array<Array<{ re: RegExp; index: number }> | null> = keys.map((k) => {
    if (k?.key !== 'regex' || !Array.isArray(k?.customOrder)) return null;
    const compiled: Array<{ re: RegExp; index: number }> = [];
    (k.customOrder as RegexRuleItem[]).forEach((rule, idx) => {
      if (!rule) return;
      const pattern = typeof rule === 'string' ? rule.trim() : String(rule.pattern || '').trim();
      // 剥离带状态的 g / y 标志，避免 comparator 多次调用 .test() 时受 lastIndex 影响
      const rawFlags = typeof rule === 'string' ? 'i' : rule.flags || 'i';
      const flags = String(rawFlags).replace(/[gy]/g, '');
      if (!pattern) return;
      try {
        compiled.push({ re: new RegExp(pattern, flags), index: idx });
      } catch (error) {
        warnInvalidRegex(typeof rule === 'string' ? { pattern } : rule, error);
      }
    });
    return compiled;
  });

  // 按排序键下标和节点名缓存正则匹配结果，将正则匹配开销从 O(n log n · R) 降为 O(n · R)
  const regexMatchCaches = customRegexLists.map((list) =>
    list && list.length > 0 ? new Map<string, number>() : null,
  );

  const getRegexMatchIndex = (name: string, keyIdx: number, regexList: Array<{ re: RegExp; index: number }>): number => {
    const str = String(name || '');
    const cache = regexMatchCaches[keyIdx];
    if (cache) {
      const cached = cache.get(str);
      if (cached !== undefined) return cached;
    }
    let matchedIdx = Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < regexList.length; i++) {
      if (regexList[i].re.test(str)) {
        matchedIdx = regexList[i].index;
        break;
      }
    }
    if (cache) cache.set(str, matchedIdx);
    return matchedIdx;
  };

  const cmpStr = (a: unknown, b: unknown) =>
    String(a || '').localeCompare(String(b || ''), undefined, {
      numeric: true,
      sensitivity: 'base',
    });
  const cmpNum = (a: unknown, b: unknown) => {
    const an = Number(a),
      bn = Number(b);
    if (Number.isNaN(an) && Number.isNaN(bn)) return 0;
    if (Number.isNaN(an)) return 1;
    if (Number.isNaN(bn)) return -1;
    return an - bn;
  };

  /**
   * IP 地址比较器
   * 支持 IPv4 用于数字排序，其他作为字符串排序
   */
  const cmpIp = (a: unknown, b: unknown) => {
    const ip4Regex = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
    const ma = String(a).match(ip4Regex);
    const mb = String(b).match(ip4Regex);

    if (ma && mb) {
      for (let i = 1; i <= 4; i++) {
        const diff = parseInt(ma[i]) - parseInt(mb[i]);
        if (diff !== 0) return diff;
      }
      return 0;
    }
    // 如果其中一个是 IPv4，让 IPv4 排在前面 (可选优化)
    if (ma) return -1;
    if (mb) return 1;

    // 否则按字符串排序
    return cmpStr(a, b);
  };

  return (ra: NodeRecord, rb: NodeRecord) => {
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!k?.key) continue;
      const key = String(k.key);
      const order = String(k.order || 'asc').toLowerCase() === 'desc' ? -1 : 1;
      const orderMap = customOrderMaps[i];

      let va: unknown, vb: unknown;
      if (key === 'regex') {
        const regexList = customRegexLists[i];
        if (!regexList || regexList.length === 0) continue;
        const raIdx = getRegexMatchIndex(ra.name, i, regexList);
        const rbIdx = getRegexMatchIndex(rb.name, i, regexList);
        // 正则置顶始终按规则优先级由高到低置顶，不受 order 影响
        if (raIdx !== rbIdx) return raIdx - rbIdx;
        continue;
      }
      if (key === 'name') {
        va = nameIgnoreEmoji ? stripLeadingEmoji(ra.name) : ra.name;
        vb = nameIgnoreEmoji ? stripLeadingEmoji(rb.name) : rb.name;
        const r = cmpStr(va, vb);
        if (r !== 0) return r * order;
        continue;
      }
      if (key === 'region') {
        va = ra.regionZh || ra.region;
        vb = rb.regionZh || rb.region;
        if (orderMap) {
          const ia = orderMap.get(String(va || ''));
          const ib = orderMap.get(String(vb || ''));
          const raIdx = ia === undefined ? Number.MAX_SAFE_INTEGER : ia;
          const rbIdx = ib === undefined ? Number.MAX_SAFE_INTEGER : ib;
          if (raIdx !== rbIdx) return (raIdx - rbIdx) * order;
        }
        const r = cmpStr(va, vb);
        if (r !== 0) return r * order;
        continue;
      }
      if (key === 'tag') {
        const tagA = Array.isArray(ra.tags) && ra.tags.length > 0 ? String(ra.tags[0] || '') : String(ra.tag || '');
        const tagB = Array.isArray(rb.tags) && rb.tags.length > 0 ? String(rb.tags[0] || '') : String(rb.tag || '');
        const r = cmpStr(tagA, tagB);
        if (r !== 0) return r * order;
        continue;
      }
      if (key === 'port') {
        const r = cmpNum(ra.port, rb.port);
        if (r !== 0) return r * order;
        continue;
      }
      if (key === 'server') {
        const r = cmpIp(ra.server, rb.server);
        if (r !== 0) return r * order;
        continue;
      }

      va = ra[key];
      vb = rb[key];

      if (orderMap) {
        const ia = orderMap.get(String(va || ''));
        const ib = orderMap.get(String(vb || ''));
        const raIdx = ia === undefined ? Number.MAX_SAFE_INTEGER : ia;
        const rbIdx = ib === undefined ? Number.MAX_SAFE_INTEGER : ib;
        if (raIdx !== rbIdx) return (raIdx - rbIdx) * order;
      }

      const r = cmpStr(va, vb);
      if (r !== 0) return r * order;
    }
    return 0;
  };
}

// ============ 主管道函数 ============

/**
 * 将 URL 列表转换为结构化 Record 列表
 */
export function nodeUrlsToRecords(
  nodeUrls: string[],
  options: { ensureRegion?: boolean; enableEmoji?: boolean; needServerPort?: boolean } = {},
): NodeRecord[] {
  const input = Array.isArray(nodeUrls) ? nodeUrls.map((s) => String(s || '').trim()).filter(Boolean) : [];

  return input.map((url) => {
    // 使用统一的解析引擎
    const nodeInfo = parseNodeInfo(url);
    const metadata = extractNodeMetadata(nodeInfo.name);

    const record: NodeRecord = {
      url,
      protocol: nodeInfo.protocol,
      name: nodeInfo.name,
      originalName: nodeInfo.name,
      region: '',
      emoji: '',
      server: nodeInfo.server || '',
      port: nodeInfo.port || '',
      metadata: metadata, // 注入完整元数据
    };

    return options.ensureRegion ? ensureRegionInfo(record, options.enableEmoji) : record;
  });
}

/**
 * 将 Record 列表写回 URL 列表
 */
export function recordsToNodeUrls(records: NodeRecord[]): string[] {
  if (!Array.isArray(records)) return [];
  return records.map((r) => {
    // 如果名称发生变化（例如被正则重命名或脚本重命名），同步更新 URL
    if (r.name && r.name !== r.originalName) {
      return setNodeName(r.url, r.protocol, r.name);
    }
    return r.url;
  });
}

export function applyNodeTransformPipeline(
  nodeUrls: string[],
  transformConfig: unknown = {},
  context: { subName?: string } = {},
): string[] {
  const cfg = normalizeConfig(transformConfig);
  if (!cfg.enabled) return nodeUrls;

  const sortKeys = cfg.sort.enabled ? cfg.sort.keys || [] : [];
  const sortKeySet = new Set(sortKeys.map((k) => String(k?.key || '')));
  const needServerPort =
    (cfg.dedup.enabled && cfg.dedup.mode !== 'url') ||
    cfg.rename.template.enabled ||
    (cfg.sort.enabled && (sortKeySet.has('server') || sortKeySet.has('port')));

  let records = nodeUrlsToRecords(nodeUrls, {
    needServerPort,
    ensureRegion: false,
  });
  if (typeof context?.subName === 'string') {
    const subName = context.subName;
    records = records.map((r) => ({ ...r, subName }));
  }

  const needRegionEmoji =
    cfg.rename.template.enabled ||
    (cfg.filter.regions.enabled && cfg.filter.regions.values.length > 0) ||
    (cfg.sort.enabled && sortKeySet.has('region')) ||
    (cfg.filter.script.enabled && cfg.filter.script.expression);

  // Stage 1: 正则过滤
  if (cfg.filter.include.enabled && cfg.filter.include.rules.length > 0) {
    records = records.filter((r) => matchesRegexRules(r.name, cfg.filter.include.rules));
  }

  if (cfg.filter.exclude.enabled && cfg.filter.exclude.rules.length > 0) {
    records = records.filter((r) => !matchesRegexRules(r.name, cfg.filter.exclude.rules));
  }

  if (cfg.filter.protocols.enabled && cfg.filter.protocols.values.length > 0) {
    const allowedProtocols = new Set(cfg.filter.protocols.values.map((value) => normalizeProtocol(value)));
    records = records.filter((r) => allowedProtocols.has(r.protocol));
  }

  if (cfg.filter.regions.enabled && cfg.filter.regions.values.length > 0) {
    const allowedRegions = new Set(cfg.filter.regions.values.map((value) => toRegionZh(value)));
    records = records.map((r) => ensureRegionInfo(r, cfg.enableEmoji)).filter((r) => Boolean(r.regionZh && allowedRegions.has(r.regionZh)));
  }

  if (cfg.filter.script.enabled && cfg.filter.script.expression) {
    records = records
      .map((r, index) => ({
        ...(needRegionEmoji ? ensureRegionInfo(r, cfg.enableEmoji) : r),
        index: index + 1,
      }))
      .filter((r) => Boolean(evaluateScriptExpression(r, cfg.filter.script.expression)));
  }

  if (cfg.filter.useless.enabled) {
    records = records.filter((r) => !isUselessNode(r));
  }

  // Stage 2: 正则重命名
  if (cfg.rename.regex.enabled && cfg.rename.regex.rules.length > 0) {
    records = records.map((r) => {
      const newName = applyRegexRename(r.name, cfg.rename.regex.rules, r);
      if (newName === r.name) return r;
      return {
        ...r,
        name: newName,
        region: '',
        regionZh: '',
        emoji: '',
      };
    });
  }

  // Stage 3: 智能去重
  if (cfg.dedup.enabled) {
    if (cfg.dedup.mode === 'url') {
      const seen = new Set();
      records = records.filter((r) => {
        if (seen.has(r.url)) return false;
        seen.add(r.url);
        return true;
      });
    } else {
      const map = new Map();
      for (const r of records) {
        const key = makeDedupKey(r, cfg);
        if (!key) {
          map.set(`__raw__:${r.url}`, r);
          continue;
        }
        map.set(key, choosePreferred(map.get(key), r, cfg.dedup.prefer.protocolOrder));
      }
      records = Array.from(map.values());
    }
  }

  // 去重后再计算 region/emoji：修复"正则改名后 region 未更新"问题，并减少大列表开销
  // 注意：extractNodeRegion 返回中文地区名，我们需要同时保存中文名和代码
  if (needRegionEmoji) {
    records = records.map((r) => ensureRegionInfo(r, cfg.enableEmoji));
  }

  // Stage 4: 受限表达式改写
  if (cfg.rename.script.enabled && cfg.rename.script.expression) {
    records = records.map((r, index) => {
      const enriched = needRegionEmoji ? r : ensureRegionInfo(r, cfg.enableEmoji);
      const newName = applyScriptRename({ ...enriched, index: index + 1 }, cfg.rename.script.expression);
      return {
        ...enriched,
        name: newName,
        url: newName ? setNodeName(enriched.url, enriched.protocol, newName) : enriched.url,
      };
    });
  }

  // Stage 5: 模板重命名
  if (cfg.rename.template.enabled) {
    const templateHasEmoji = cfg.rename.template.template.includes('{emoji}');
    const groupBuckets = new Map<string, NodeRecord[]>();
    for (const r of records) {
      const gk = getIndexGroupKey(r, cfg.rename.template.indexScope);
      const arr = groupBuckets.get(gk) || [];
      arr.push(r);
      groupBuckets.set(gk, arr);
    }

    const nextIndex = new Map<string, number>();
    for (const [gk, arr] of groupBuckets.entries()) {
      nextIndex.set(gk, cfg.rename.template.indexStart);
      for (const r of arr) {
        const regionText = cfg.rename.template.regionAlias[r.region] || r.region;
        const protocolText = cfg.rename.template.protocolAlias[r.protocol] || r.protocol;
        const currentIndex = nextIndex.get(gk) ?? cfg.rename.template.indexStart;
        nextIndex.set(gk, currentIndex + 1);

        const vars = {
          emoji: r.emoji,
          region: regionText,
          protocol: protocolText,
          index: padIndex(currentIndex, cfg.rename.template.indexPad),
          name: templateHasEmoji ? stripLeadingEmoji(r.name) : r.name,
          server: r.server,
          port: r.port,
          subName: typeof r.subName === 'string' ? r.subName : '',
        };
        const newName = renderTemplate(cfg.rename.template.template, vars, r);
        r.name = newName;
        r.url = setNodeName(r.url, r.protocol, newName);
      }
    }
  } else if (cfg.rename.regex.enabled && cfg.rename.regex.rules.length > 0) {
    // 仅正则时也要写回 URL
    records = records.map((r) => ({
      ...r,
      url: r.name ? setNodeName(r.url, r.protocol, r.name) : r.url,
    }));
  }

  // Stage 6: 排序
  if (cfg.sort.enabled && cfg.sort.keys.length > 0) {
    records.sort(makeComparator(cfg.sort));
  }

  return records.map((r) => r.url);
}
