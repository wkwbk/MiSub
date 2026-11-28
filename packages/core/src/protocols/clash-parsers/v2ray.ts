import type { ClashProxy } from '../../types.js';
import { nodeIRToClashProxy } from '../../ir/clash-ir.js';
import {
  parseTrojanUrlToNodeIR,
  parseVlessUrlToNodeIR,
  parseVmessUrlToNodeIR,
} from '../../ir/url-parsers/v2ray.js';

export function parseVlessUrl(url: string): ClashProxy | null {
  return nodeIRToClashProxy(parseVlessUrlToNodeIR(url));
}

export function parseTrojanUrl(url: string): ClashProxy | null {
  return nodeIRToClashProxy(parseTrojanUrlToNodeIR(url));
}

export function parseVmessUrl(url: string): ClashProxy | null {
  return nodeIRToClashProxy(parseVmessUrlToNodeIR(url));
}
