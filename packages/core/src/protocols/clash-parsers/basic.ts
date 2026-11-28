import type { ClashProxy } from '../../types.js';
import { nodeIRToClashProxy } from '../../ir/clash-ir.js';
import { parseHttpsUrlToNodeIR, parseSocks5UrlToNodeIR } from '../../ir/url-parsers/basic.js';

export function parseHttpsUrl(url: string, isTls = true): ClashProxy | null {
  return nodeIRToClashProxy(parseHttpsUrlToNodeIR(url, isTls));
}

export function parseSocks5Url(url: string): ClashProxy | null {
  return nodeIRToClashProxy(parseSocks5UrlToNodeIR(url));
}
