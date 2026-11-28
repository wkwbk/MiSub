import { cleanControlChars } from './name-utils.js';

/**
 * 清理 INI 格式中的非法节点名字符
 */
export function sanitizeIniNodeName(
  name: string | undefined | null,
  { stripQuotesAndSemicolon = false }: { stripQuotesAndSemicolon?: boolean } = {},
): string {
  if (!name) return 'Untitled';
  let safe = cleanControlChars(name).replace(/,/g, ' ').replace(/=/g, '-');
  if (stripQuotesAndSemicolon) {
    safe = safe.replace(/;/g, ' ').replace(/["']/g, '');
  }
  safe = safe.replace(/\s+/g, ' ').trim();
  return safe || 'Untitled';
}

/**
 * 对 INI 参数值按需加双引号
 */
export function quoteIniValue(value: unknown, { emptyForFalsy = false }: { emptyForFalsy?: boolean } = {}): string {
  if (emptyForFalsy ? !value : value === undefined || value === null) return '';
  const strValue = String(value);
  if (/[,\s"=]/.test(strValue)) {
    return `"${strValue.replace(/"/g, '\\"')}"`;
  }
  return strValue;
}
