<script setup lang="ts">
import { ref, watch } from 'vue';
import { RefreshCw } from '@lucide/vue';
import { request } from '@/lib/http.js';
import { copyTextToClipboard } from '@/utils/clipboard.js';
import Modal from '@/components/ui/Modal.vue';
import Select from '@/components/ui/Select.vue';
import type { WorkerCommandResult, WorkerInfo, WorkerLogsMeta } from '../types.js';

const UPGRADE_CORE_OPTIONS = [
  { value: 'upgrade_xray', label: 'Xray-core (VLESS / VMess / Trojan / SS)' },
  { value: 'upgrade_singbox', label: 'sing-box (Hysteria2 / TUIC v5)' },
];

const props = defineProps<{
  logsShow: boolean;
  logsWorker: WorkerInfo | null;
  upgradeShow: boolean;
  upgradeWorker: WorkerInfo | null;
  commandBusy: boolean;
}>();

const emit = defineEmits<{
  'update:logsShow': [value: boolean];
  'update:upgradeShow': [value: boolean];
  'confirm-upgrade': [worker: WorkerInfo, action: 'upgrade_xray' | 'upgrade_singbox', proxyPrefix: string];
  flash: [message: string, isError?: boolean];
}>();

const logsLoading = ref(false);
const logsLines = ref<string[]>([]);
const logsMeta = ref<WorkerLogsMeta>({});
const upgradeProxyPrefix = ref('');
const upgradeTarget = ref<'upgrade_xray' | 'upgrade_singbox'>('upgrade_xray');

async function refreshWorkerLogs() {
  if (!props.logsWorker) return;
  logsLoading.value = true;
  try {
    const res = await request<{
      success: boolean;
      lines?: string[];
      xrayRunning?: boolean;
      xrayVersion?: string;
      singboxRunning?: boolean;
      singboxVersion?: string;
      lastError?: string;
      lastCommandResult?: WorkerCommandResult;
      error?: string;
    }>(`/api/agent/workers/${encodeURIComponent(props.logsWorker.id)}/logs`);
    if (res.success) {
      logsLines.value = Array.isArray(res.lines) ? res.lines : [];
      logsMeta.value = {
        xrayRunning: res.xrayRunning,
        xrayVersion: res.xrayVersion,
        singboxRunning: res.singboxRunning,
        singboxVersion: res.singboxVersion,
        lastError: res.lastError,
        lastCommandResult: res.lastCommandResult,
      };
    } else {
      emit('flash', res.error || '拉取运行日志失败', true);
    }
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    logsLoading.value = false;
  }
}

watch(
  () => [props.logsShow, props.logsWorker?.id] as const,
  ([open, workerId]) => {
    if (open && workerId) {
      logsLines.value = [];
      void refreshWorkerLogs();
    }
  },
);

async function copyWorkerLogs() {
  if (logsLines.value.length === 0) return;
  const ok = await copyTextToClipboard(logsLines.value.join('\n'));
  emit('flash', ok ? '运行日志已复制到剪贴板' : '复制日志失败', !ok);
}

function submitUpgrade() {
  if (!props.upgradeWorker) return;
  emit('confirm-upgrade', props.upgradeWorker, upgradeTarget.value, upgradeProxyPrefix.value);
}
</script>

<template>
  <!-- Worker Core Logs Modal -->
  <Modal
    :show="logsShow"
    size="2xl"
    :show-confirm="false"
    cancel-text="关闭"
    @update:show="(val) => emit('update:logsShow', val)"
  >
    <template #title>
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          <h3 class="text-sm font-semibold text-fg truncate">
            内核运行日志 · {{ logsWorker?.name || logsWorker?.id }}
          </h3>
          <p class="text-[11px] text-fg-muted mt-0.5 font-mono">
            Xray: {{ logsMeta.xrayRunning ? '运行中' : '未运行' }}
            <span v-if="logsMeta.xrayVersion"> ({{ logsMeta.xrayVersion }})</span>
            <span> · sing-box: {{ logsMeta.singboxRunning ? '运行中' : '待命' }}</span>
            <span v-if="logsMeta.singboxVersion"> ({{ logsMeta.singboxVersion }})</span>
            <span v-if="logsMeta.lastError" class="text-rose-500"> · {{ logsMeta.lastError }}</span>
          </p>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center gap-1 rounded-md border border-line text-xs text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
            @click="copyWorkerLogs"
          >
            复制日志
          </button>
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center gap-1 rounded-md border border-line text-xs text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
            :disabled="logsLoading"
            @click="refreshWorkerLogs"
          >
            <RefreshCw class="h-3 w-3" :class="logsLoading ? 'animate-spin' : ''" />
            刷新
          </button>
        </div>
      </div>
    </template>
    <template #body>
      <div class="space-y-2 text-xs">
        <div
          v-if="logsMeta.lastCommandResult"
          class="px-3 py-1.5 rounded-md border font-mono text-[11px]"
          :class="
            logsMeta.lastCommandResult.ok
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-500'
          "
        >
          最近远控结果 [{{ logsMeta.lastCommandResult.action }}]: {{ logsMeta.lastCommandResult.message || (logsMeta.lastCommandResult.ok ? '成功' : '失败') }}
        </div>
        <pre
          class="max-h-96 overflow-y-auto rounded-md modal-inset-surface text-fg p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all"
        >{{ logsLoading && logsLines.length === 0 ? '正在拉取最新日志...' : logsLines.length > 0 ? logsLines.join('\n') : '暂无内核输出日志（若开启了 --dry-run 则不会启动子进程）' }}</pre>
      </div>
    </template>
  </Modal>

  <!-- Upgrade Core Modal -->
  <Modal
    :show="upgradeShow"
    size="sm"
    confirm-text="下发升级"
    :confirm-loading="commandBusy"
    @update:show="(val) => emit('update:upgradeShow', val)"
    @confirm="submitUpgrade"
  >
    <template #title>
      <h3 class="text-base font-semibold text-fg">
        升级节点内核 · {{ upgradeWorker?.name }}
      </h3>
    </template>
    <template #body>
      <div class="space-y-3 text-xs">
        <p class="text-fg-muted">
          将从官方 Release 仓库拉取最新版本匹配当前系统架构并原子替换后重启服务。
        </p>
        <div class="space-y-1">
          <span class="block text-fg-muted">选择目标内核</span>
          <Select v-model="upgradeTarget" :options="UPGRADE_CORE_OPTIONS" size="sm" />
        </div>
        <label class="block space-y-1">
          <span class="text-fg-muted">可选 GitHub 下载代理前缀（国内机器推荐填写）</span>
          <input
            v-model="upgradeProxyPrefix"
            type="text"
            placeholder="如 https://gh-proxy.com/"
            class="w-full h-8 px-2.5 rounded-md border border-line bg-inset text-fg focus:border-line-strong focus:outline-none font-mono"
          />
        </label>
      </div>
    </template>
  </Modal>
</template>
