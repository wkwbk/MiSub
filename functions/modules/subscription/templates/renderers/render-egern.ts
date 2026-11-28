import * as yaml from 'js-yaml';
import {
  normalizeUnifiedTemplateModel,
  type TemplateGroup,
  type TemplateRule,
  type UnifiedTemplateModelInput,
} from '../template-model.js';
import { pinRemoteRuleUrl } from '../builtin-rules-provider.js';
import { resolveModelNodeIRs } from '../../core/client-shared.js';
import { buildEgernProxyFromIR } from '../../core/exporters/egern-exporter.js';

export interface RenderEgernOptions {
  nodeList?: string;
  isChinaClient?: boolean;
  [key: string]: unknown;
}

function s(val: unknown): string {
  if (val === undefined || val === null) return '';
  return String(val)
    .replace(/[\r\n]/g, '')
    .trim();
}

function mapPolicyGroup(group: TemplateGroup): Record<string, Record<string, unknown>> {
  const type = s(group.type || 'select').toLowerCase();
  const policies = Array.isArray(group.members) ? group.members.filter(Boolean).map((p) => s(p)) : [];

  if (type === 'url-test' || type === 'urltest' || type === 'auto-test') {
    return {
      auto_test: {
        name: s(group.name),
        policies,
        interval: Number(group.options?.interval) || 600,
        tolerance: Number(group.options?.tolerance) || 100,
      },
    };
  }

  if (type === 'fallback') {
    return {
      fallback: {
        name: s(group.name),
        policies,
        interval: Number(group.options?.interval) || 600,
      },
    };
  }

  return {
    select: {
      name: s(group.name),
      policies,
    },
  };
}

function mapRule(
  rule: TemplateRule,
  { isChinaClient = false }: { isChinaClient?: boolean } = {},
): Record<string, Record<string, unknown>> | null {
  if (typeof rule === 'string') return null;
  const type = s(rule.type).toLowerCase();
  if (!type) return null;
  const policy = s(rule.policy || 'DIRECT');
  const value = s(rule.value);

  if (type === 'final' || type === 'match') {
    return { default: { policy } };
  }

  if (type === 'rule-set' && /^https?:\/\//i.test(value)) {
    return {
      rule_set: {
        match: pinRemoteRuleUrl(value, { isChinaClient }),
        policy,
        update_interval: 86400,
      },
    };
  }

  const targetType = type.replace(/-/g, '_');

  return {
    [targetType]: {
      match: value,
      policy,
    },
  };
}

export function renderEgernFromTemplateModel(
  model: UnifiedTemplateModelInput,
  options: RenderEgernOptions = {},
): string {
  const normalizedModel = normalizeUnifiedTemplateModel(model);
  const nodeIRs = resolveModelNodeIRs(normalizedModel, options);

  const proxies = nodeIRs
    .map(buildEgernProxyFromIR)
    .filter((item): item is Record<string, Record<string, unknown>> => Boolean(item));

  const policyGroups = normalizedModel.groups
    .filter((group) => Array.isArray(group.members) && group.members.length > 0)
    .map(mapPolicyGroup);

  const rules = normalizedModel.rules
    .map((rule) => mapRule(rule, { isChinaClient: options.isChinaClient }))
    .filter((item): item is Record<string, Record<string, unknown>> => Boolean(item));

  const config: Record<string, unknown> = {
    general: {
      dns_server: ['https://223.5.5.5/dns-query', 'https://120.53.53.53/dns-query', '223.5.5.5'],
      ipv6: false,
    },
    proxies,
    policy_groups: policyGroups,
    rules,
  };

  if (normalizedModel.settings.managedConfigUrl) {
    config.auto_update = {
      url: s(normalizedModel.settings.managedConfigUrl),
      interval: normalizedModel.settings.interval || 86400,
    };
  }

  return yaml.dump(config, {
    indent: 2,
    lineWidth: -1,
    noRefs: true,
    sortKeys: false,
    quotingType: '"',
    forceQuotes: true,
  });
}
