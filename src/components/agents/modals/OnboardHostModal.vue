<script setup lang="ts">
import { computed, reactive } from 'vue';
import { copyTextToClipboard } from '@/utils/clipboard.js';
import Switch from '@/components/ui/Switch.vue';
import Modal from '@/components/ui/Modal.vue';

const props = defineProps<{
  show: boolean;
  endpoint: string;
  hasToken: boolean;
  tempToken?: string;
}>();

const emit = defineEmits<{
  'update:show': [value: boolean];
  flash: [message: string, isError?: boolean];
}>();

const onboardForm = reactive({
  name: '',
  region: 'JP',
  id: '',
  publicHost: '',
  withSingbox: false,
});

const onboardArgsSnippet = computed(() => {
  const parts = [
    `--master "${props.endpoint.trim() || 'https://master.example.com'}"`,
    `--token "${(props.tempToken || '').trim() || '<YOUR_MASTER_OR_WORKER_TOKEN>'}"`,
  ];
  if (onboardForm.name.trim()) parts.push(`--name "${onboardForm.name.trim()}"`);
  if (onboardForm.region.trim()) parts.push(`--region "${onboardForm.region.trim()}"`);
  if (onboardForm.id.trim()) parts.push(`--id "${onboardForm.id.trim()}"`);
  if (onboardForm.publicHost.trim()) parts.push(`--public-host "${onboardForm.publicHost.trim()}"`);
  if (onboardForm.withSingbox) parts.push('--with-singbox');
  return parts.join(' ');
});

const onboardEnvSnippet = computed(() => {
  const lines = [
    `MISUB_MASTER_URL=${props.endpoint.trim() || 'https://master.example.com'}`,
    `MISUB_WORKER_TOKEN=${(props.tempToken || '').trim() || '<YOUR_MASTER_OR_WORKER_TOKEN>'}`,
    `MISUB_WORKER_NAME=${onboardForm.name.trim() || 'JP-Edge-01'}`,
    `MISUB_WORKER_REGION=${onboardForm.region.trim() || 'JP'}`,
  ];
  if (onboardForm.id.trim()) lines.push(`MISUB_WORKER_ID=${onboardForm.id.trim()}`);
  if (onboardForm.publicHost.trim()) lines.push(`MISUB_PUBLIC_HOST=${onboardForm.publicHost.trim()}`);
  return lines.join('\n');
});

async function copyOnboardSnippet(kind: 'args' | 'env') {
  const text = kind === 'args' ? onboardArgsSnippet.value : onboardEnvSnippet.value;
  const ok = await copyTextToClipboard(text);
  emit('flash', ok ? '接入参数已复制到剪贴板' : '复制失败，请手动复制', !ok);
}
</script>

<template>
  <Modal
    :show="show"
    size="lg"
    :show-confirm="false"
    cancel-text="关闭"
    @update:show="(val) => emit('update:show', val)"
  >
    <template #title>
      <div>
        <h3 class="text-base font-semibold text-fg">接入新主机（配置参数生成）</h3>
        <p class="text-[11px] text-fg-muted mt-0.5">
          生成当前控制面的纯连接参数与环境变量片段，便于在目标 VPS 快速部署接入
        </p>
      </div>
    </template>

    <template #body>
      <div class="space-y-4 text-xs">
        <div class="modal-section-card rounded-md p-3 space-y-1 text-fg-muted leading-relaxed">
          <div class="font-semibold text-fg">合规部署说明</div>
          <p>
            为严格遵守 Cloudflare 平台安全规范，面板前端未内置任何安装脚本与内核下载地址。请在目标服务器参考仓库文档
            <code class="px-1 py-0.5 rounded bg-hover font-mono text-fg">agents/README.md</code>
            获取独立部署命令，并填入下方参数。
          </p>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 modal-section-card rounded-md p-3">
          <div class="space-y-0.5">
            <span class="text-[11px] text-fg-muted">Master Agent 地址</span>
            <div class="font-mono text-fg break-all">{{ endpoint || '尚未配置（请先在「连接设置」保存）' }}</div>
          </div>
          <div class="space-y-0.5">
            <span class="text-[11px] text-fg-muted">认证密钥状态</span>
            <div class="text-fg">
              {{
                (tempToken || '').trim()
                  ? '已从输入框读取临时密钥'
                  : hasToken
                    ? '服务端已加密保存密钥（粘贴参数后请手动替换为实际 Worker Token）'
                    : '尚未保存密钥'
              }}
            </div>
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label class="space-y-1">
            <span class="block text-fg-muted">主机名称 (--name，可选)</span>
            <input
              v-model="onboardForm.name"
              type="text"
              placeholder="如 JP-Tokyo-01"
              class="w-full h-8 px-2.5 rounded-md border border-line bg-inset text-fg focus:border-line-strong focus:outline-none"
            />
          </label>
          <label class="space-y-1">
            <span class="block text-fg-muted">地区标签 (--region，可选)</span>
            <input
              v-model="onboardForm.region"
              type="text"
              placeholder="如 JP / SG / US"
              class="w-full h-8 px-2.5 rounded-md border border-line bg-inset text-fg focus:border-line-strong focus:outline-none"
            />
          </label>
          <label class="space-y-1">
            <span class="block text-fg-muted">主机 ID (--id，留空默认按主机名生成)</span>
            <input
              v-model="onboardForm.id"
              type="text"
              placeholder="如 jp-01"
              class="w-full h-8 px-2.5 rounded-md border border-line bg-inset text-fg font-mono focus:border-line-strong focus:outline-none"
            />
          </label>
          <label class="space-y-1">
            <span class="block text-fg-muted">公网地址 (--public-host，留空自动探测 IP)</span>
            <input
              v-model="onboardForm.publicHost"
              type="text"
              placeholder="如 jp.example.com"
              class="w-full h-8 px-2.5 rounded-md border border-line bg-inset text-fg font-mono focus:border-line-strong focus:outline-none"
            />
          </label>
        </div>

        <Switch v-model="onboardForm.withSingbox" label="附加双内核启用标记（Hysteria2 / TUIC v5 支持）" />

        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <span class="font-semibold text-fg">CLI 参数片段（配合 agents/README.md 安装命令使用）</span>
            <button
              type="button"
              class="px-2.5 py-1 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
              @click="copyOnboardSnippet('args')"
            >
              复制参数片段
            </button>
          </div>
          <pre class="overflow-x-auto rounded-md modal-inset-surface text-fg p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all">{{ onboardArgsSnippet }}</pre>
        </div>

        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <span class="font-semibold text-fg">环境变量参数块（worker.env）</span>
            <button
              type="button"
              class="px-2.5 py-1 rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
              @click="copyOnboardSnippet('env')"
            >
              复制环境变量
            </button>
          </div>
          <pre class="overflow-x-auto rounded-md modal-inset-surface text-fg p-3 font-mono text-[11px] leading-relaxed">{{ onboardEnvSnippet }}</pre>
        </div>
      </div>
    </template>
  </Modal>
</template>
