import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import {
  SUBSCRIPTION_UA_PRESETS,
  buildSubscriptionRequestHeaders,
  sanitizeCustomHeaders,
  sanitizeCustomUserAgent,
  validateCustomHeaderName,
  validateCustomHeaderValue,
} from '@misub/core/utils/custom-headers.js';
import { generateCombinedNodeList } from '../../functions/services/subscription-service.js';
import { fetchSubscriptionNodes } from '../../functions/modules/subscription/security/node-fetcher.js';
import {
  handleBatchUpdateNodesRequest,
  handleNodeCountRequest,
} from '../../functions/modules/handlers/node-handler.js';
import AdvancedOptions from '@/components/modals/SubscriptionEditModal/AdvancedOptions.vue';
import { createI18n } from '@/i18n/index.js';
import { createMemoryD1 } from '../helpers/memory-d1.js';

describe('#524 自定义 User-Agent、Happ/INCY 预设与自定义请求头', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('UA 预设包含 Happ 与 INCY', () => {
    const values = SUBSCRIPTION_UA_PRESETS.map((p) => p.value);
    expect(values).toContain('Happ/2.4.0');
    expect(values).toContain('INCY/1.0');
  });

  it('校验并清洗自定义请求头，允许常用客户端头并过滤危险或注入头', () => {
    expect(validateCustomHeaderName('x-hwid')).toEqual({ valid: true });
    expect(validateCustomHeaderName('X-Device-Model')).toEqual({ valid: true });
    expect(validateCustomHeaderName('Host')).toEqual({ valid: false, reason: 'forbidden' });
    expect(validateCustomHeaderName('Cookie')).toEqual({ valid: false, reason: 'forbidden' });
    expect(validateCustomHeaderName('Authorization')).toEqual({ valid: false, reason: 'forbidden' });
    expect(validateCustomHeaderName('Proxy-Authorization')).toEqual({ valid: false, reason: 'forbidden' });
    expect(validateCustomHeaderName('CF-Connecting-IP')).toEqual({ valid: false, reason: 'forbidden' });
    expect(validateCustomHeaderName('Sec-Fetch-Mode')).toEqual({ valid: false, reason: 'forbidden' });
    expect(validateCustomHeaderName('bad header:name')).toEqual({ valid: false, reason: 'format' });
    expect(validateCustomHeaderValue("val\r\nX-Injected: evil")).toEqual({ valid: false, reason: 'control' });

    const sanitized = sanitizeCustomHeaders({
      'x-hwid': '  device-123  ',
      'x-device-model': 'iPhone16,1',
      'x-ver-os': 'iOS 18.1',
      Host: 'evil.example.com',
      Cookie: 'session=leak',
      'User-Agent': 'Should-Not-Override',
      'X-Injected': "bad\r\nvalue",
      'Bad Header': 'nope',
    });

    expect(sanitized).toEqual({
      'x-hwid': 'device-123',
      'x-device-model': 'iPhone16,1',
      'x-ver-os': 'iOS 18.1',
    });

    expect(sanitizeCustomUserAgent("  Happ/2.4.0\r\nEvil: 1  ")).toBe('Happ/2.4.0Evil: 1');

    const built = buildSubscriptionRequestHeaders('CustomClient/9.9', {
      'x-hwid': 'abc',
      'user-agent': 'InjectedUA',
      Host: 'evil.com',
    });
    expect(built).toEqual({
      'x-hwid': 'abc',
      'User-Agent': 'CustomClient/9.9',
    });
  });

  it('在 subscription-service、node-fetcher、node_count 与 batch_update 拉取链路透传任意 UA 与安全自定义请求头', async () => {
    const clashYaml = `proxies:\n  - name: HK 1\n    type: trojan\n    server: example.com\n    port: 443\n    password: pass\n`;
    const capturedHeaders = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input, init) => {
        const headerObj = {};
        const headers =
          input instanceof Request ? input.headers : new Headers(init?.headers || {});
        headers.forEach((value, key) => {
          headerObj[key.toLowerCase()] = value;
        });
        capturedHeaders.push(headerObj);
        return new Response(clashYaml, { status: 200 });
      }),
    );

    const subItem = {
      id: 'sub-custom-hdr',
      name: 'HappSub',
      url: 'https://airport.example.com/sub',
      enabled: true,
      customUserAgent: 'MyArbitraryClient/3.1',
      customHeaders: {
        'x-hwid': 'hw-9988',
        'x-device-model': 'Mac15,3',
        Host: 'evil.example.com',
        Cookie: 'secret=1',
      },
    };

    await generateCombinedNodeList({}, { enableAccessLog: false }, 'DefaultUA', [subItem], '', null, false);
    expect(capturedHeaders[0]['user-agent']).toBe('MyArbitraryClient/3.1');
    expect(capturedHeaders[0]['x-hwid']).toBe('hw-9988');
    expect(capturedHeaders[0]['x-device-model']).toBe('Mac15,3');
    expect(capturedHeaders[0]['host']).toBeUndefined();
    expect(capturedHeaders[0]['cookie']).toBeUndefined();

    await fetchSubscriptionNodes(
      subItem.url,
      subItem.name,
      'DefaultUA',
      subItem.customUserAgent,
      false,
      '',
      null,
      false,
      false,
      false,
      null,
      subItem,
    );
    expect(capturedHeaders[1]['user-agent']).toBe('MyArbitraryClient/3.1');
    expect(capturedHeaders[1]['x-hwid']).toBe('hw-9988');
    expect(capturedHeaders[1]['cookie']).toBeUndefined();

    const db = createMemoryD1({ subscriptions: [subItem] });
    const countRes = await handleNodeCountRequest(
      new Request('https://panel.example.com/api/node_count', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: subItem.url,
          userAgent: subItem.customUserAgent,
          customHeaders: subItem.customHeaders,
          persist: false,
        }),
      }),
      { MISUB_DB: db },
    );
    expect(countRes.status).toBe(200);
    // traffic request + nodeCount request both carry safe custom headers
    expect(capturedHeaders[2]['x-hwid']).toBe('hw-9988');
    expect(capturedHeaders[3]['user-agent']).toBe('MyArbitraryClient/3.1');
    expect(capturedHeaders[3]['x-device-model']).toBe('Mac15,3');
    expect(capturedHeaders[3]['host']).toBeUndefined();

    const batchRes = await handleBatchUpdateNodesRequest(
      new Request('https://panel.example.com/api/batch_update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscriptionIds: ['sub-custom-hdr'] }),
      }),
      { MISUB_DB: db },
    );
    expect(batchRes.status).toBe(200);
    expect(capturedHeaders[4]['user-agent']).toBe('MyArbitraryClient/3.1');
    expect(capturedHeaders[4]['x-hwid']).toBe('hw-9988');
    expect(capturedHeaders[4]['cookie']).toBeUndefined();
  });

  it('AdvancedOptions.vue 支持自由输入自定义 UA、快捷添加常用头及拦截提示受保护请求头', async () => {
    let model = {
      customUserAgent: '',
      customHeaders: {},
      website: '',
      notes: '',
      enableNodeCache: false,
      plusAsSpace: false,
      excludeTraffic: false,
    };

    const wrapper = mount(AdvancedOptions, {
      props: {
        editingSubscription: model,
        'onUpdate:editingSubscription': async (next) => {
          model = next;
          await wrapper.setProps({ editingSubscription: next });
        },
      },
      global: {
        plugins: [createI18n({ initialLocale: 'zh-CN' })],
      },
    });

    const uaInput = wrapper.get('[data-testid="subscription-custom-ua-input"]');
    await uaInput.setValue('Happ/2.4.0 CustomBuild');
    expect(model.customUserAgent).toBe('Happ/2.4.0 CustomBuild');
    expect(wrapper.text()).toContain('当前 UA: Happ/2.4.0 CustomBuild');

    await wrapper.get('[data-testid="quick-header-chip-x-hwid"]').trigger('click');
    await wrapper.get('[data-testid="custom-header-value-0"]').setValue('hw-001');
    expect(model.customHeaders).toEqual({ 'x-hwid': 'hw-001' });

    await wrapper.get('[data-testid="add-custom-header-btn"]').trigger('click');
    await wrapper.get('[data-testid="custom-header-name-1"]').setValue('Host');
    await wrapper.get('[data-testid="custom-header-value-1"]').setValue('bad.example.com');
    expect(wrapper.get('[data-testid="custom-header-error-1"]').text()).toContain('Host');
    expect(model.customHeaders).toEqual({ 'x-hwid': 'hw-001' });

    await wrapper.get('[data-testid="remove-custom-header-1"]').trigger('click');
    await wrapper.get('[data-testid="remove-custom-header-0"]').trigger('click');
    expect(model.customHeaders).toEqual({});
  });
});
