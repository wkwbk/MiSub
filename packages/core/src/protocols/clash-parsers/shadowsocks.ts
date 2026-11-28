import type { ClashProxy } from '../../types.js';
import { nodeIRToClashProxy } from '../../ir/clash-ir.js';
import {
  parseSsdUrlToNodeIR,
  parseSsrUrlToNodeIR,
  parseSsUrlToNodeIR,
} from '../../ir/url-parsers/shadowsocks.js';

export function parseSsUrl(url: string): ClashProxy | null {
  return nodeIRToClashProxy(parseSsUrlToNodeIR(url));
}

export function parseSsrUrl(url: string): ClashProxy | null {
  return nodeIRToClashProxy(parseSsrUrlToNodeIR(url));
}

export function parseSsdUrl(url: string): ClashProxy | null {
  return nodeIRToClashProxy(parseSsdUrlToNodeIR(url));
}
