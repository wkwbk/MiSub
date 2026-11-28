import type { ClashProxy } from '../../types.js';
import { nodeIRToClashProxy } from '../../ir/clash-ir.js';
import {
  parseAnytlsUrlToNodeIR,
  parseHysteria2UrlToNodeIR,
  parseSnellUrlToNodeIR,
  parseTuicUrlToNodeIR,
  parseWireguardUrlToNodeIR,
} from '../../ir/url-parsers/modern.js';

export function parseHysteria2Url(url: string): ClashProxy | null {
  return nodeIRToClashProxy(parseHysteria2UrlToNodeIR(url));
}

export function parseTuicUrl(url: string): ClashProxy | null {
  return nodeIRToClashProxy(parseTuicUrlToNodeIR(url));
}

export function parseWireguardUrl(url: string): ClashProxy | null {
  return nodeIRToClashProxy(parseWireguardUrlToNodeIR(url));
}

export function parseSnellUrl(url: string): ClashProxy | null {
  return nodeIRToClashProxy(parseSnellUrlToNodeIR(url));
}

export function parseAnytlsUrl(url: string): ClashProxy | null {
  return nodeIRToClashProxy(parseAnytlsUrlToNodeIR(url));
}
