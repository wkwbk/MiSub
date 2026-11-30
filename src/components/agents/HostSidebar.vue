<script setup lang="ts">
import { computed, ref } from 'vue';
import { Eye, EyeOff, Plus, Search } from '@lucide/vue';
import { formatPublicHost, getMemPercent } from './constants.js';
import type { WorkerInfo } from './types.js';

const props = defineProps<{
  workers: WorkerInfo[];
  selectedWorkerId: string;
  hideIp: boolean;
}>();

const emit = defineEmits<{
  select: [workerId: string];
  onboard: [];
  'toggle-hide-ip': [];
}>();

const hostSearchQuery = ref('');
const hostStatusFilter = ref<'all' | 'online' | 'offline'>('all');

const onlineWorkers = computed(() => props.workers.filter((w) => w.online));

const filteredWorkers = computed(() => {
  const q = hostSearchQuery.value.trim().toLowerCase();
  return props.workers.filter((wk) => {
    if (hostStatusFilter.value === 'online' && !wk.online) return false;
    if (hostStatusFilter.value === 'offline' && wk.online) return false;
    if (!q) return true;
    const hostPart = props.hideIp ? '' : wk.publicHost;
    const hay = `${wk.name} ${wk.region || ''} ${hostPart} ${wk.id}`.toLowerCase();
    return hay.includes(q);
  });
});
</script>

<template>
  <aside class="w-full lg:w-[272px] lg:shrink-0 rounded-md border border-line bg-surface overflow-hidden">
    <div class="p-3 border-b border-line space-y-2.5">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-xs font-semibold text-fg">
          主机列表（{{ onlineWorkers.length }}/{{ workers.length }} 在线）
        </h2>
        <div class="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            class="inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors"
            :class="
              hideIp
                ? 'border-line-strong bg-active text-fg'
                : 'border-line bg-transparent text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg'
            "
            :title="hideIp ? '显示公网 IP' : '隐藏公网 IP'"
            :aria-label="hideIp ? '显示公网 IP' : '隐藏公网 IP'"
            @click="emit('toggle-hide-ip')"
          >
            <EyeOff v-if="hideIp" class="h-3.5 w-3.5" />
            <Eye v-else class="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            class="inline-flex h-7 px-2 items-center gap-1 rounded-md border border-line bg-transparent text-[11px] font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
            @click="emit('onboard')"
          >
            <Plus class="h-3 w-3" />
            接入主机
          </button>
        </div>
      </div>

      <!-- Host Search Box -->
      <div class="relative">
        <Search class="h-3.5 w-3.5 text-fg-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          v-model="hostSearchQuery"
          type="text"
          placeholder="搜索主机名 / 地区 / IP..."
          class="w-full h-8 pl-8 pr-2.5 text-xs rounded-md border border-line bg-inset text-fg focus:border-line-strong focus:outline-none"
        />
      </div>

      <!-- Status Filter Pills -->
      <div class="grid grid-cols-3 gap-1 rounded-md border border-line bg-inset p-0.5 text-[11px]">
        <button
          type="button"
          class="py-1 rounded-md border transition-colors"
          :class="
            hostStatusFilter === 'all'
              ? 'bg-active text-fg border-line-strong font-semibold'
              : 'border-transparent text-fg-muted hover:text-fg'
          "
          @click="hostStatusFilter = 'all'"
        >
          全部 ({{ workers.length }})
        </button>
        <button
          type="button"
          class="py-1 rounded-md border transition-colors"
          :class="
            hostStatusFilter === 'online'
              ? 'bg-active text-fg border-line-strong font-semibold'
              : 'border-transparent text-fg-muted hover:text-fg'
          "
          @click="hostStatusFilter = 'online'"
        >
          在线 ({{ onlineWorkers.length }})
        </button>
        <button
          type="button"
          class="py-1 rounded-md border transition-colors"
          :class="
            hostStatusFilter === 'offline'
              ? 'bg-active text-fg border-line-strong font-semibold'
              : 'border-transparent text-fg-muted hover:text-fg'
          "
          @click="hostStatusFilter = 'offline'"
        >
          离线 ({{ workers.length - onlineWorkers.length }})
        </button>
      </div>
    </div>

    <div v-if="workers.length === 0" class="p-4 text-xs text-fg-muted">
      暂无注册的主机。在目标机器运行 <code class="px-1 py-0.5 rounded bg-hover">worker-agent</code> 即可自动接入。
    </div>
    <div v-else-if="filteredWorkers.length === 0" class="p-4 text-xs text-fg-muted">
      没有匹配筛选条件的主机。
    </div>
    <div
      v-else
      class="flex lg:flex-col gap-2 overflow-x-auto lg:overflow-x-visible lg:overflow-y-auto lg:max-h-[calc(100vh-230px)] p-2.5"
    >
      <button
        v-for="wk in filteredWorkers"
        :key="wk.id"
        type="button"
        class="min-w-[220px] lg:min-w-0 w-full text-left rounded-md border p-2.5 transition-colors space-y-1.5"
        :class="
          selectedWorkerId === wk.id
            ? 'border-line-strong bg-active/50'
            : 'border-line bg-elevated-card hover:border-line-strong hover:bg-hover/60'
        "
        @click="emit('select', wk.id)"
      >
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 min-w-0">
            <span
              class="h-2 w-2 rounded-full shrink-0"
              :class="wk.online ? 'bg-emerald-500' : 'bg-fg-subtle'"
            />
            <span class="text-xs font-semibold text-fg truncate">{{ wk.name }}</span>
            <span class="text-[10px] px-1.5 py-0.5 rounded bg-hover text-fg-muted shrink-0">
              {{ wk.region || 'AUTO' }}
            </span>
          </div>
          <span class="text-[10px] font-mono text-fg-muted shrink-0">{{ wk.inboundsCount }} 入站</span>
        </div>

        <div class="flex items-center justify-between gap-2 text-[11px] font-mono text-fg-muted">
          <span class="truncate">{{ formatPublicHost(wk.publicHost, hideIp) }}</span>
          <span class="shrink-0">v{{ wk.appliedVersion }}/v{{ wk.configVersion }}</span>
        </div>

        <div v-if="wk.metrics" class="space-y-1 pt-0.5">
          <div class="flex items-center justify-between text-[10px] font-mono text-fg-muted">
            <span>CPU {{ wk.metrics.cpuPercent.toFixed(0) }}%</span>
            <span>MEM {{ getMemPercent(wk.metrics) }}%</span>
          </div>
          <div class="grid grid-cols-2 gap-1.5">
            <div class="h-1 rounded-full bg-hover overflow-hidden">
              <div
                class="h-full transition-all"
                :class="wk.metrics.cpuPercent >= 85 ? 'bg-rose-500' : 'bg-emerald-500'"
                :style="{ width: `${Math.min(100, wk.metrics.cpuPercent)}%` }"
              />
            </div>
            <div class="h-1 rounded-full bg-hover overflow-hidden">
              <div
                class="h-full bg-sky-500 transition-all"
                :style="{ width: `${getMemPercent(wk.metrics)}%` }"
              />
            </div>
          </div>
        </div>
      </button>
    </div>
  </aside>
</template>
