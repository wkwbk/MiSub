const KNOWN_PROXY_CLIENT_REGEX =
  /clash|flclash|flyclash|butterfly|verge|v2ray|surge|loon|shadowrocket|quantumult|stash|shadowsocks|mihomo|mihomo\.party|meta|nekobox|nekoray|sfi|sfa|sfra|sing-box|singbox|surfboard|hiddify|karing|egern|sparkle|nyanpasu|yuetu|月兔|cfw|clashforwindows/i;

/**
 * 国内外常见 IM / 社交 / 协同平台内置浏览器与链接预览爬虫标识
 */
const IM_OR_CRAWLER_AGENT_REGEX =
  /MicroMessenger|MQQBrowser|QQ\/|WeCom|wxwork|DingTalk|Feishu|Lark|AliApp|AlipayClient|baiduboxapp|Baiduspider|Bytespider|BytedanceWebview|Weibo|TBS\/|xiaohongshu|\bxhs\b|TelegramBot|WhatsApp|Discordbot|Slackbot|Twitterbot|facebookexternalhit|Facebot|LinkedInBot|SkypeUriPreview/i;

const EXPLICIT_FORMAT_QUERY_KEYS = [
  'target',
  'flag',
  'callback_token',
  'clash',
  'singbox',
  'sing-box',
  'surge',
  'loon',
  'base64',
  'v2ray',
  'trojan',
  'quanx',
  'egern',
  'shadowrocket',
  'nodes',
] as const;

export function isKnownProxyClientAgent(userAgent: string): boolean {
  if (!userAgent) return false;
  return KNOWN_PROXY_CLIENT_REGEX.test(userAgent);
}

/**
 * 判断是否为 IM / 社交平台内置浏览器或链接预览爬虫
 * 命中代理客户端白名单或内部回调标识时无条件放行，防止误杀
 */
export function isCrawlerOrImAgent(userAgent: string): boolean {
  if (!userAgent) return false;
  if (isKnownProxyClientAgent(userAgent) || /MiSub-Backend/i.test(userAgent)) {
    return false;
  }
  return IM_OR_CRAWLER_AGENT_REGEX.test(userAgent);
}

/**
 * 判断订阅请求是否应分流至浏览器门户/重定向分支
 */
export function shouldRouteToBrowserPortal(request: Request, url: URL): boolean {
  const rawParam = url.searchParams.get('raw');
  if (rawParam === '1' || rawParam === 'true') {
    return false;
  }
  for (const key of EXPLICIT_FORMAT_QUERY_KEYS) {
    if (url.searchParams.has(key)) {
      return false;
    }
  }
  const userAgent = request.headers.get('User-Agent') || '';
  if (isKnownProxyClientAgent(userAgent)) {
    return false;
  }
  const acceptHeader = (request.headers.get('Accept') || '').toLowerCase();
  return acceptHeader.includes('text/html');
}

/**
 * 判断是否为浏览器请求（用于伪装/公开页逻辑）
 * 排除常见的代理客户端 User-Agent
 */
export function isBrowserAgent(userAgent: string): boolean {
  if (!userAgent) return false;
  const isBrowser =
    /Mozilla/i.test(userAgent) &&
    /Chrome|Safari|Edge|Opera|Firefox|Via|UCBrowser|Quark|MQQBrowser|Konqueror/i.test(userAgent);

  const isProxyOrBot =
    /clash|flclash|flyclash|butterfly|v2ray|surge|loon|shadowrocket|quantumult|stash|shadowsocks|mihomo|mihomo\.party|meta|nekobox|nekoray|sfi|sfa|sfra|sing-box|surfboard|hiddify|karing|egern|sparkle|nyanpasu|yuetu|月兔|dio|dart|flutter|http-client|okhttp|axios|postman|curl|wget|go-http-client|python|java/i.test(
      userAgent,
    );

  return isBrowser && !isProxyOrBot;
}

export function isHiddifyAgent(userAgent: string): boolean {
  return /hiddify/i.test(userAgent || '');
}

/**
 * 根据 User-Agent 和 URL 参数确定目标格式
 */
export function determineTargetFormat(userAgent: string, searchParams: URLSearchParams): string {
  let targetFormat = searchParams.get('target');
  if (!targetFormat) {
    const supportedFormats = [
      'clash',
      'singbox',
      'surge',
      'loon',
      'base64',
      'v2ray',
      'trojan',
      'quanx',
      'egern',
      'shadowrocket',
      'nodes',
    ];
    for (const format of supportedFormats) {
      if (searchParams.has(format)) {
        targetFormat = format === 'v2ray' || format === 'trojan' ? 'base64' : format;
        break;
      }
    }
  }

  if (targetFormat) {
    const normalizedTarget = targetFormat.toLowerCase();
    if (normalizedTarget === 'singbox' || normalizedTarget === 'sing-box') {
      return 'singbox';
    }
    if (normalizedTarget === 'surge') {
      const ver = searchParams.get('ver');
      const safeVer = ver && /^\d+$/.test(ver) ? parseInt(ver, 10) : 4;
      return `surge&ver=${safeVer}`;
    }
    if (normalizedTarget.startsWith('surge&ver=')) {
      return normalizedTarget;
    }
    return targetFormat;
  }

  const ua = (userAgent || '').toLowerCase();

  if (ua.includes('surge')) {
    const surgeMatch = ua.match(/surge(?:\s*-?\s*mac)?\/(\d+)/);
    if (surgeMatch) {
      const version = parseInt(surgeMatch[1], 10);
      // iOS Surge特别处理：优先使用最新兼容版本
      const iosSurgeVer = ua.includes('surge/') && !ua.includes('mac') ? 4 : Math.max(2, version);
      return `surge&ver=${iosSurgeVer}`;
    }
    // 默认 Surge 使用版本 4
    return 'surge&ver=4';
  }

  const uaMapping: ReadonlyArray<[string, string]> = [
    // Hiddify UA 通常同时包含 ClashMeta / sing-box，必须优先匹配客户端本身。
    // 通用订阅默认使用 sing-box JSON；如需 Clash 可显式传入 target=clash。
    ['hiddify', 'singbox'],

    ['flclash', 'clash'],
    ['flyclash', 'clash'],
    ['butterfly', 'clash'],
    ['mihomo', 'clash'],
    ['clash.meta', 'clash'],
    ['clash-verge', 'clash'],
    ['mihomo.party', 'clash'],
    ['mihomo-party', 'clash'],
    ['clash-party', 'clash'],
    ['clash party', 'clash'],
    ['sparkle', 'clash'],
    ['clash-nyanpasu', 'clash'],
    ['nyanpasu', 'clash'],
    ['karing', 'clash'],
    ['meta', 'clash'],

    ['stash', 'clash'],
    ['nekoray', 'clash'],
    ['nekobox', 'clash'],
    ['surfboard', 'clash'],
    ['cfw', 'clash'],
    ['clashforwindows', 'clash'],
    ['egern', 'egern'],
    ['yuetu', 'clash'],
    ['月兔', 'clash'],
    ['sing-box', 'singbox'],
    ['singbox', 'singbox'],
    ['sfa/', 'singbox'],
    ['sfi/', 'singbox'],
    ['sfm/', 'singbox'],
    ['sft/', 'singbox'],
    // Shadowrocket / 小火箭 prefers raw base64 subscription content for adaptive links.
    ['shadowrocket', 'base64'],
    ['v2rayn', 'base64'],
    ['v2rayng', 'base64'],
    ['loon', 'loon'],
    ['quantumult x', 'quanx'],
    ['quantumult%20x', 'quanx'],
    ['quantumult-x', 'quanx'],
    ['quantumult', 'quanx'],

    ['clash', 'clash'],
  ];

  for (const [keyword, format] of uaMapping) {
    if (ua.includes(keyword)) {
      return format;
    }
  }

  return 'base64';
}

/**
 * 判断是否为 Mihomo (Clash Meta) 核心或兼容核心
 * 用于启用 Meta 专用语法（如 dialer-proxy）
 */
export function isMetaCore(userAgent: string, searchParams?: URLSearchParams): boolean {
  // 支持通过 URL 参数强制开启 meta 模式 (e.g., &meta=true)
  if (searchParams && (searchParams.get('meta') === '1' || searchParams.get('meta') === 'true')) {
    return true;
  }

  if (!userAgent) return false;
  const ua = userAgent.toLowerCase();

  // 包含 meta, mihomo, verge, flclash, stash, party, nekobox 等识别特征
  // [注意] 我们将 'clash' 放在稍后的位置，并与 core 关键字结合
  const isMetaKeyword =
    /mihomo|mihomo\.party|meta|verge|flclash|flyclash|butterfly|stash|nekoray|nekobox|party|surfboard|sparkle|nyanpasu|karing/i.test(
      ua,
    );

  // 如果 UA 包含 clash 但不属于已知的传统核心，通常现代客户端都支持/使用 Meta 核心特性
  const isModernClash = ua.includes('clash') && !ua.includes('clash-for-windows') && !ua.includes('clash.for.windows');

  return isMetaKeyword || isModernClash;
}

export interface SingboxClientVersion {
  major: number;
  minor: number;
}

/**
 * 从查询参数 (?sbver=1.14) 或 User-Agent (SFA/1.14.6 ... sing-box 1.14.6) 提取 sing-box 内核版本
 */
export function parseSingboxClientVersion(
  userAgent = '',
  searchParams?: URLSearchParams,
): SingboxClientVersion | null {
  const explicitVer = searchParams?.get('sbver') || searchParams?.get('singbox_version') || '';
  if (explicitVer) {
    const queryMatch = explicitVer.trim().match(/^v?(\d+)\.(\d+)/i);
    if (queryMatch) {
      return {
        major: Number.parseInt(queryMatch[1], 10),
        minor: Number.parseInt(queryMatch[2], 10),
      };
    }
  }

  const ua = String(userAgent || '');
  if (!ua) return null;

  const singboxMatch = ua.match(/(?:sing-box|sfra)[/\s]+v?(\d+)\.(\d+)/i);
  if (singboxMatch) {
    return {
      major: Number.parseInt(singboxMatch[1], 10),
      minor: Number.parseInt(singboxMatch[2], 10),
    };
  }

  const clientMatch = ua.match(/(?:^|[\s(;])(?:sfa|sfi|sfm|sft)[/\s]+v?(\d+)\.(\d+)/i);
  if (clientMatch) {
    return {
      major: Number.parseInt(clientMatch[1], 10),
      minor: Number.parseInt(clientMatch[2], 10),
    };
  }

  return null;
}

export function isSingbox114OrLater(userAgent = '', searchParams?: URLSearchParams): boolean {
  const ver = parseSingboxClientVersion(userAgent, searchParams);
  if (!ver) return false;
  return ver.major > 1 || (ver.major === 1 && ver.minor >= 14);
}

export function isSingboxBefore114(userAgent = '', searchParams?: URLSearchParams): boolean {
  const ver = parseSingboxClientVersion(userAgent, searchParams);
  if (!ver) return false;
  return ver.major < 1 || (ver.major === 1 && ver.minor < 14);
}
