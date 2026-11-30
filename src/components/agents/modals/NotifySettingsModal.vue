<script setup lang="ts">
import { reactive, ref, watch } from 'vue';
import { Bell, Send } from '@lucide/vue';
import { request } from '@/lib/http.js';
import Modal from '@/components/ui/Modal.vue';
import Switch from '@/components/ui/Switch.vue';
import type { NotifyConfig } from '../types.js';

const props = defineProps<{
  show: boolean;
}>();

const emit = defineEmits<{
  'update:show': [value: boolean];
  flash: [message: string, isError?: boolean];
}>();

const loading = ref(false);
const saving = ref(false);
const testing = ref(false);

const hasTelegramToken = ref(false);
const hasWebhookSecret = ref(false);
const clearTelegramToken = ref(false);
const clearWebhookSecret = ref(false);

const telegramBotToken = ref('');
const webhookSecret = ref('');

const form = reactive<NotifyConfig>({
  enabled: false,
  telegramChatId: '',
  webhookUrl: '',
  events: {
    workerOffline: true,
    coreError: true,
    certExpiring: true,
    quotaWarning: true,
    maxIpAlert: true,
  },
});

async function loadNotifyConfig() {
  loading.value = true;
  try {
    const res = await request<{ success: boolean; config?: NotifyConfig; error?: string }>('/api/agent/notify/config');
    if (res.success && res.config) {
      form.enabled = Boolean(res.config.enabled);
      form.telegramChatId = res.config.telegramChatId || '';
      form.webhookUrl = res.config.webhookUrl || '';
      hasTelegramToken.value = Boolean(res.config.hasTelegramToken);
      hasWebhookSecret.value = Boolean(res.config.hasWebhookSecret);
      form.events = {
        workerOffline: res.config.events?.workerOffline ?? true,
        coreError: res.config.events?.coreError ?? true,
        certExpiring: res.config.events?.certExpiring ?? true,
        quotaWarning: res.config.events?.quotaWarning ?? true,
        maxIpAlert: res.config.events?.maxIpAlert ?? true,
      };
      telegramBotToken.value = '';
      webhookSecret.value = '';
      clearTelegramToken.value = false;
      clearWebhookSecret.value = false;
    } else if (!res.success) {
      emit('flash', res.error || '加载告警通知配置失败', true);
    }
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    loading.value = false;
  }
}

async function saveConfig() {
  saving.value = true;
  try {
    const payload: Record<string, unknown> = {
      enabled: form.enabled,
      telegramChatId: form.telegramChatId.trim(),
      webhookUrl: form.webhookUrl.trim(),
      clearTelegramToken: clearTelegramToken.value,
      clearWebhookSecret: clearWebhookSecret.value,
      events: { ...form.events },
    };
    if (telegramBotToken.value.trim()) {
      payload.telegramBotToken = telegramBotToken.value.trim();
    }
    if (webhookSecret.value.trim()) {
      payload.webhookSecret = webhookSecret.value.trim();
    }

    const res = await request<{ success: boolean; config?: NotifyConfig; error?: string }>('/api/agent/notify/config', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!res.success) {
      emit('flash', res.error || '保存告警通知配置失败', true);
      return;
    }
    emit('flash', '告警通知配置已保存');
    emit('update:show', false);
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    saving.value = false;
  }
}

async function sendTestNotify() {
  testing.value = true;
  try {
    const res = await request<{ success: boolean; message?: string; error?: string }>('/api/agent/notify/test', {
      method: 'POST',
    });
    if (!res.success) {
      emit('flash', res.error || '发送测试通知失败', true);
      return;
    }
    emit('flash', res.message || '测试通知已发送，请检查 Telegram 或 Webhook 接收端');
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    testing.value = false;
  }
}

watch(
  () => props.show,
  (open) => {
    if (open) void loadNotifyConfig();
  },
);
</script>

<template>
  <Modal
    :show="show"
    size="md"
    confirm-text="保存设置"
    :confirm-loading="saving"
    @update:show="(val) => emit('update:show', val)"
    @confirm="saveConfig"
  >
    <template #title>
      <div class="flex items-center gap-2">
        <Bell class="h-4 w-4 text-emerald-500" />
        <h3 class="text-base font-semibold text-fg">
          告警通知设置（Master）
        </h3>
      </div>
    </template>

    <template #body>
      <div v-if="loading" class="py-8 text-center text-xs text-fg-muted">
        正在加载告警通知配置...
      </div>

      <div v-else class="space-y-4 text-xs">
        <div class="modal-section-card p-3 flex items-center justify-between gap-3">
          <div>
            <p class="font-semibold text-fg">启用自动告警通知</p>
            <p class="text-[11px] text-fg-muted mt-0.5">
              由 Master Agent 在服务端实时评估事件并防抖发送（同类告警 30 分钟冷却）。
            </p>
          </div>
          <Switch v-model="form.enabled" />
        </div>

        <!-- Telegram -->
        <div class="modal-section-card p-3.5 space-y-2.5">
          <div class="flex items-center justify-between">
            <span class="font-semibold text-fg">Telegram Bot 推送</span>
            <span
              v-if="hasTelegramToken && !clearTelegramToken"
              class="text-[11px] font-mono text-status-success"
            >
              已保存 Token
            </span>
          </div>

          <div class="space-y-1">
            <div class="flex items-center justify-between">
              <span class="text-fg-muted">Bot Token</span>
              <button
                v-if="hasTelegramToken"
                type="button"
                class="text-[11px] text-status-danger hover:underline"
                @click="clearTelegramToken = !clearTelegramToken"
              >
                {{ clearTelegramToken ? '撤销清空' : '清空已存 Token' }}
              </button>
            </div>
            <input
              v-model="telegramBotToken"
              type="password"
              autocomplete="off"
              :placeholder="clearTelegramToken ? '保存后将清空 Bot Token' : hasTelegramToken ? '留空表示保持当前 Token 不变' : '如 123456:ABC-DEF...'"
              class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none"
            />
          </div>

          <label class="block space-y-1">
            <span class="text-fg-muted">Chat ID（个人或群组 ID）</span>
            <input
              v-model="form.telegramChatId"
              type="text"
              placeholder="如 -1001234567890"
              class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none"
            />
          </label>
        </div>

        <!-- Webhook -->
        <div class="modal-section-card p-3.5 space-y-2.5">
          <div class="flex items-center justify-between">
            <span class="font-semibold text-fg">自定义 Webhook 推送</span>
            <span
              v-if="hasWebhookSecret && !clearWebhookSecret"
              class="text-[11px] font-mono text-status-success"
            >
              已配置 HMAC 密钥
            </span>
          </div>

          <label class="block space-y-1">
            <span class="text-fg-muted">Webhook URL（POST JSON）</span>
            <input
              v-model="form.webhookUrl"
              type="text"
              placeholder="https://example.com/hooks/misub-alert"
              class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none"
            />
          </label>

          <div class="space-y-1">
            <div class="flex items-center justify-between">
              <span class="text-fg-muted">可选签名 Secret（写入 X-MiSub-Signature 请求头）</span>
              <button
                v-if="hasWebhookSecret"
                type="button"
                class="text-[11px] text-status-danger hover:underline"
                @click="clearWebhookSecret = !clearWebhookSecret"
              >
                {{ clearWebhookSecret ? '撤销清空' : '清空密钥' }}
              </button>
            </div>
            <input
              v-model="webhookSecret"
              type="password"
              autocomplete="off"
              :placeholder="clearWebhookSecret ? '保存后将清空 Secret' : hasWebhookSecret ? '留空表示保持当前 Secret' : '可选，用于验证请求签名'"
              class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle font-mono focus:border-line-strong focus:outline-none"
            />
          </div>
        </div>

        <!-- Trigger Events -->
        <div class="modal-section-card p-3.5 space-y-2">
          <span class="block font-semibold text-fg mb-1">订阅告警事件</span>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Switch v-model="form.events.workerOffline" label="主机离线 (>30s 无心跳)" />
            <Switch v-model="form.events.coreError" label="Xray / sing-box 运行报错" />
            <Switch v-model="form.events.certExpiring" label="TLS 证书临期 (≤ 7 天)" />
            <Switch v-model="form.events.quotaWarning" label="用户流量达到 90% / 100%" />
            <Switch v-model="form.events.maxIpAlert" label="并发在线 IP 超限 (连续 2 次)" />
          </div>
        </div>

        <div class="flex items-center justify-between gap-2 pt-1">
          <span class="text-[11px] text-fg-muted">提示：测试按钮将使用服务端已保存的配置发送测试消息。</span>
          <button
            type="button"
            class="inline-flex h-8 px-3 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
            :disabled="testing || saving"
            @click="sendTestNotify"
          >
            <Send class="h-3.5 w-3.5" />
            {{ testing ? '发送中...' : '发送测试通知' }}
          </button>
        </div>
      </div>
    </template>
  </Modal>
</template>
