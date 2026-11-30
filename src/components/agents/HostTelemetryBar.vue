<script setup lang="ts">
import { Code2, Download, RotateCcw, Terminal, Trash2 } from '@lucide/vue';
import { formatBytes, formatDuration } from '@misub/core/utils/format-utils.js';
import {
  formatCoreVersion,
  formatPublicHost,
  formatRate,
  getDiskPercent,
  getMemPercent,
  getSwapPercent,
} from './constants.js';
import type { WorkerInfo } from './types.js';

defineProps<{
  worker: WorkerInfo;
  commandBusy: boolean;
  hideIp: boolean;
}>();

const emit = defineEmits<{
  restart: [action: 'restart_xray' | 'restart_singbox'];
  upgrade: [];
  logs: [];
  preview: [];
  delete: [];
}>();
</script>

<template>
  <section class="rounded-md border border-line bg-surface p-4 space-y-3 shadow-none">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div class="space-y-1 min-w-0">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="text-sm font-semibold text-fg">
            {{ worker.name }} ({{ worker.region || 'AUTO' }})
          </h2>
          <span
            :class="
              worker.online
                ? 'bg-status-success-bg text-status-success border border-status-success-border'
                : 'bg-hover text-fg-muted border border-line'
            "
            class="px-2 py-0.5 rounded-full text-[11px]"
          >
            {{ worker.online ? '在线' : '离线' }}
          </span>
          <span class="px-2 py-0.5 rounded-md border border-line bg-inset text-[11px] font-mono text-fg-muted">
            配置 v{{ worker.appliedVersion }} / v{{ worker.configVersion }}
          </span>
          <span
            v-if="worker.certs && worker.certs.length > 0"
            class="px-2 py-0.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 text-[11px] font-mono text-emerald-600 dark:text-emerald-400"
            :title="worker.certs.map((c) => `${c.domain} (${c.daysLeft}d)`).join(', ')"
          >
            TLS {{ worker.certs.length }} 张证书
          </span>
        </div>
        <div class="flex flex-wrap items-center gap-3 text-[11px] text-fg-muted font-mono">
          <span>{{ formatPublicHost(worker.publicHost, hideIp) }} · {{ worker.os }}/{{ worker.arch }}</span>
          <span :title="worker.xrayVersion || ''">
            Xray:
            <strong class="text-fg font-medium">
              {{
                worker.dryRun
                  ? 'Dry-Run'
                  : worker.xrayRunning
                    ? `运行中${formatCoreVersion(worker.xrayVersion) ? ` (${formatCoreVersion(worker.xrayVersion)})` : ''}`
                    : worker.xrayInstalled
                      ? `已安装未运行${formatCoreVersion(worker.xrayVersion) ? ` (${formatCoreVersion(worker.xrayVersion)})` : ''}`
                      : '未安装'
              }}
            </strong>
          </span>
          <span :title="worker.singboxVersion || ''">
            sing-box:
            <strong class="text-fg font-medium">
              {{
                worker.dryRun
                  ? 'Dry-Run'
                  : worker.singboxRunning
                    ? `运行中${formatCoreVersion(worker.singboxVersion) ? ` (${formatCoreVersion(worker.singboxVersion)})` : ''}`
                    : worker.singboxInstalled
                      ? `按需待命${formatCoreVersion(worker.singboxVersion) ? ` (${formatCoreVersion(worker.singboxVersion)})` : ''}`
                      : '未安装'
              }}
            </strong>
          </span>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-1.5 shrink-0">
        <button
          type="button"
          class="inline-flex h-7 px-2.5 items-center gap-1 rounded-md border border-line text-[11px] text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
          :disabled="!worker.online || commandBusy"
          @click="emit('restart', 'restart_xray')"
        >
          <RotateCcw class="h-3 w-3" />
          重启 Xray
        </button>
        <button
          v-if="worker.singboxRunning || worker.singboxInstalled"
          type="button"
          class="inline-flex h-7 px-2.5 items-center gap-1 rounded-md border border-line text-[11px] text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
          :disabled="!worker.online || commandBusy"
          @click="emit('restart', 'restart_singbox')"
        >
          <RotateCcw class="h-3 w-3" />
          重启 SB
        </button>
        <button
          type="button"
          class="inline-flex h-7 px-2.5 items-center gap-1 rounded-md border border-line text-[11px] text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
          :disabled="!worker.online || commandBusy"
          @click="emit('upgrade')"
        >
          <Download class="h-3 w-3" />
          升级内核
        </button>
        <button
          type="button"
          class="inline-flex h-7 px-2.5 items-center gap-1 rounded-md border border-line text-[11px] text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
          @click="emit('logs')"
        >
          <Terminal class="h-3 w-3" />
          查看日志
        </button>
        <button
          type="button"
          class="inline-flex h-7 px-2.5 items-center gap-1 rounded-md border border-line text-[11px] text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
          @click="emit('preview')"
        >
          <Code2 class="h-3 w-3" />
          预览配置
        </button>
        <button
          v-if="!worker.online"
          type="button"
          class="inline-flex h-7 px-2.5 items-center gap-1 rounded-md border border-rose-500/40 text-[11px] text-rose-500 hover:bg-rose-500/10 transition-colors disabled:opacity-50"
          :disabled="commandBusy"
          @click="emit('delete')"
        >
          <Trash2 class="h-3 w-3" />
          移除主机
        </button>
      </div>
    </div>

    <div
      v-if="worker.metrics"
      class="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-2.5 pt-2.5 border-t border-line/70 text-[11px]"
    >
      <div class="rounded-md border border-line/70 bg-inset/50 px-3 py-2 flex flex-col justify-between gap-1.5 min-w-0">
        <div class="flex items-center justify-between gap-2 whitespace-nowrap">
          <span class="text-fg-muted shrink-0">CPU 负载</span>
          <span class="font-mono font-medium text-fg tabular-nums">{{ worker.metrics.cpuPercent.toFixed(1) }}%</span>
        </div>
        <div class="h-1.5 w-full rounded-full bg-hover overflow-hidden">
          <div
            class="h-full transition-all"
            :class="worker.metrics.cpuPercent >= 85 ? 'bg-rose-500' : 'bg-emerald-500'"
            :style="{ width: `${Math.min(100, worker.metrics.cpuPercent)}%` }"
          />
        </div>
      </div>

      <div
        class="rounded-md border border-line/70 bg-inset/50 px-3 py-2 flex flex-col justify-between gap-1.5 min-w-0"
        :title="
          worker.metrics.swapTotalBytes && worker.metrics.swapTotalBytes > 0
            ? `Swap: ${formatBytes(worker.metrics.swapUsedBytes || 0, 1)} / ${formatBytes(worker.metrics.swapTotalBytes, 1)}`
            : ''
        "
      >
        <div class="flex items-center justify-between gap-2 whitespace-nowrap">
          <span class="text-fg-muted shrink-0">内存占用</span>
          <span class="font-mono font-medium text-fg tabular-nums">{{ getMemPercent(worker.metrics) }}%</span>
        </div>
        <div class="h-1.5 w-full rounded-full bg-hover overflow-hidden">
          <div
            class="h-full bg-sky-500 transition-all"
            :style="{ width: `${getMemPercent(worker.metrics)}%` }"
          />
        </div>
        <div class="text-[10px] font-mono text-fg-muted truncate tabular-nums">
          {{ formatBytes(worker.metrics.memUsedBytes, 1) }} / {{ formatBytes(worker.metrics.memTotalBytes, 1) }}
          <template v-if="worker.metrics.swapTotalBytes && worker.metrics.swapTotalBytes > 0">
            · Swap {{ getSwapPercent(worker.metrics) }}%
          </template>
        </div>
      </div>

      <div class="rounded-md border border-line/70 bg-inset/50 px-3 py-2 flex flex-col justify-between gap-1.5 min-w-0">
        <div class="flex items-center justify-between gap-2 whitespace-nowrap">
          <span class="text-fg-muted shrink-0">磁盘占用</span>
          <span class="font-mono font-medium text-fg tabular-nums">
            {{ worker.metrics.diskTotalBytes && worker.metrics.diskTotalBytes > 0 ? `${getDiskPercent(worker.metrics)}%` : '-' }}
          </span>
        </div>
        <div class="h-1.5 w-full rounded-full bg-hover overflow-hidden">
          <div
            v-if="worker.metrics.diskTotalBytes && worker.metrics.diskTotalBytes > 0"
            class="h-full transition-all"
            :class="
              getDiskPercent(worker.metrics) >= 85
                ? 'bg-rose-500'
                : getDiskPercent(worker.metrics) >= 70
                  ? 'bg-amber-500'
                  : 'bg-emerald-500'
            "
            :style="{ width: `${getDiskPercent(worker.metrics)}%` }"
          />
        </div>
        <div class="text-[10px] font-mono text-fg-muted truncate tabular-nums">
          {{
            worker.metrics.diskTotalBytes && worker.metrics.diskTotalBytes > 0
              ? `${formatBytes(worker.metrics.diskUsedBytes || 0, 1)} / ${formatBytes(worker.metrics.diskTotalBytes, 1)}`
              : '未采集'
          }}
        </div>
      </div>

      <div class="rounded-md border border-line/70 bg-inset/50 px-3 py-2 flex flex-col justify-between gap-1 min-w-0">
        <span class="text-fg-muted whitespace-nowrap">TCP / UDP</span>
        <div class="flex flex-col gap-0.5 text-[11px] font-mono font-medium text-fg tabular-nums">
          <span class="truncate">TCP {{ worker.metrics.tcpConnections ?? 0 }}</span>
          <span class="truncate text-fg-muted">UDP {{ worker.metrics.udpConnections ?? 0 }}</span>
        </div>
      </div>

      <div class="rounded-md border border-line/70 bg-inset/50 px-3 py-2 flex flex-col justify-between gap-1 min-w-0">
        <span class="text-fg-muted whitespace-nowrap">实时网速</span>
        <div class="flex flex-col gap-0.5 text-[11px] font-mono font-medium text-fg tabular-nums">
          <span class="truncate">↓ {{ formatRate(worker.metrics.rxBytesPerSec) }}</span>
          <span class="truncate text-fg-muted">↑ {{ formatRate(worker.metrics.txBytesPerSec) }}</span>
        </div>
      </div>

      <div class="rounded-md border border-line/70 bg-inset/50 px-3 py-2 flex flex-col justify-between gap-1 min-w-0">
        <span class="text-fg-muted whitespace-nowrap">主机运行时长</span>
        <span class="font-mono font-medium text-fg truncate">
          {{ worker.metrics.uptimeSec ? formatDuration(worker.metrics.uptimeSec) : '-' }}
        </span>
      </div>
    </div>

    <div
      v-if="worker.lastError"
      class="flex items-center justify-between gap-2 px-3 py-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 text-[11px] text-rose-500"
    >
      <span class="truncate font-mono" :title="worker.lastError">最近异常: {{ worker.lastError }}</span>
      <button
        type="button"
        class="shrink-0 px-2 py-0.5 rounded border border-rose-500/40 hover:bg-rose-500/15 text-rose-500 font-medium transition-colors"
        @click="emit('logs')"
      >
        查看日志
      </button>
    </div>
    <div
      v-if="worker.lastCommandResult"
      class="text-[11px] truncate"
      :class="worker.lastCommandResult.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'"
      :title="worker.lastCommandResult.message || ''"
    >
      最近指令: {{ worker.lastCommandResult.action }} · {{ worker.lastCommandResult.message || (worker.lastCommandResult.ok ? '成功' : '失败') }}
    </div>
  </section>
</template>
