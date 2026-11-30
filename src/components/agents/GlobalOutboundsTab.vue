<script setup lang="ts">
import { computed, ref } from 'vue';
import { Globe2, Pencil, Plus, Search, Trash2 } from '@lucide/vue';
import { request } from '@/lib/http.js';
import Switch from '@/components/ui/Switch.vue';
import { formatIPStrategyLabel } from './constants.js';
import type { GlobalOutboundSpec, WorkerInfo } from './types.js';

const props = defineProps<{
  outbounds: GlobalOutboundSpec[];
  workers: WorkerInfo[];
}>();

const emit = defineEmits<{
  create: [];
  edit: [ob: GlobalOutboundSpec];
  refresh: [];
  flash: [message: string, isError?: boolean];
}>();

const searchQuery = ref('');
const togglingId = ref('');

const filteredOutbounds = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return props.outbounds;
  return props.outbounds.filter((ob) => {
    const hay = `${ob.tag} ${ob.protocol} ${ob.remark || ''}`.toLowerCase();
    return hay.includes(q);
  });
});

function workerNameById(id: string): string {
  return props.workers.find((w) => w.id === id)?.name || id;
}

async function toggleOutbound(ob: GlobalOutboundSpec) {
  togglingId.value = ob.id;
  try {
    const nextEnabled = !ob.enabled;
    const res = await request<{ success: boolean; error?: string }>(
      `/api/agent/outbounds/${encodeURIComponent(ob.id)}/toggle`,
      { method: 'POST', body: JSON.stringify({ enabled: nextEnabled }) },
    );
    if (res.success) {
      emit('flash', `全局出站「${ob.tag}」已${nextEnabled ? '启用' : '停用'}，关联主机配置已更新`);
      emit('refresh');
    } else {
      emit('flash', res.error || '切换出站状态失败', true);
    }
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    togglingId.value = '';
  }
}

async function deleteOutbound(ob: GlobalOutboundSpec) {
  try {
    const res = await request<{ success: boolean; error?: string }>(
      `/api/agent/outbounds/${encodeURIComponent(ob.id)}`,
      { method: 'DELETE' },
    );
    if (res.success) {
      emit('flash', `已删除全局出站「${ob.tag}」，关联主机配置已同步更新`);
      emit('refresh');
    } else {
      emit('flash', res.error || '删除全局出站失败', true);
    }
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  }
}
</script>

<template>
  <div class="space-y-3 text-xs">
    <!-- Top Bar -->
    <div class="flex flex-wrap items-center justify-between gap-2.5">
      <div class="relative w-full sm:w-64">
        <Search class="h-3.5 w-3.5 text-fg-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          v-model="searchQuery"
          type="text"
          placeholder="搜索 Outbound Tag / 协议 / 备注..."
          class="w-full h-8 pl-8 pr-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
        />
      </div>
      <button
        type="button"
        class="inline-flex h-8 px-3 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-line-strong bg-active text-xs font-semibold text-fg hover:bg-hover transition-colors"
        @click="emit('create')"
      >
        <Plus class="h-3.5 w-3.5" />
        新建 / 导入全局出站
      </button>
    </div>

    <!-- Empty State -->
    <div
      v-if="filteredOutbounds.length === 0"
      class="py-12 px-4 flex flex-col items-center justify-center text-center gap-3 rounded-md border border-line bg-elevated-card"
    >
      <div class="h-10 w-10 rounded-full border border-line bg-inset flex items-center justify-center text-fg-muted">
        <Globe2 class="h-5 w-5" />
      </div>
      <div class="space-y-1 max-w-md">
        <p class="text-sm font-medium text-fg">
          {{ outbounds.length === 0 ? '尚未添加全局复用出站' : '没有符合条件的出站' }}
        </p>
        <p class="text-xs text-fg-muted leading-relaxed">
          将 WARP (WireGuard)、住宅 SOCKS5 或上游节点导入全局出站库后，可一次性挂载到任意多台主机并供路由策略集统一引用。
        </p>
      </div>
      <button
        v-if="outbounds.length === 0"
        type="button"
        class="inline-flex h-8 px-3.5 items-center gap-1.5 rounded-md border border-line-strong bg-active text-xs font-semibold text-fg hover:bg-hover transition-colors"
        @click="emit('create')"
      >
        <Plus class="h-3.5 w-3.5" />
        添加第一个全局出站
      </button>
    </div>

    <!-- Table -->
    <div v-else class="rounded-md border border-line bg-elevated-card overflow-hidden">
      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs border-collapse">
          <thead>
            <tr class="border-b border-line bg-inset/60 text-[11px] text-fg-muted">
              <th class="py-2.5 px-3 font-medium whitespace-nowrap">Tag</th>
              <th class="py-2.5 px-3 font-medium whitespace-nowrap">协议</th>
              <th class="py-2.5 px-3 font-medium">备注 / 策略</th>
              <th class="py-2.5 px-3 font-medium">生效主机</th>
              <th class="w-16 py-2.5 px-3 font-medium whitespace-nowrap">启用</th>
              <th class="py-2.5 px-3 font-medium text-right whitespace-nowrap">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="ob in filteredOutbounds"
              :key="ob.id"
              class="border-b border-line/60 last:border-b-0 hover:bg-hover/40 transition-colors"
              :class="ob.enabled ? '' : 'opacity-65'"
            >
              <td class="py-2.5 px-3 font-mono font-semibold text-fg whitespace-nowrap">
                {{ ob.tag }}
              </td>
              <td class="py-2.5 px-3 whitespace-nowrap">
                <span class="px-1.5 py-0.5 rounded border border-line bg-hover text-fg uppercase font-mono text-[11px] font-medium">
                  {{ ob.protocol }}
                </span>
              </td>
              <td class="py-2.5 px-3 text-fg-muted">
                <span>{{ ob.remark || '-' }}</span>
                <span
                  v-if="ob.protocol === 'freedom' && ob.domainStrategy && ob.domainStrategy !== 'auto'"
                  class="ml-1.5 inline-flex items-center px-1.5 py-0.5 rounded border border-line bg-inset text-[10px] font-mono text-fg-muted"
                >
                  {{ formatIPStrategyLabel(ob.domainStrategy) }}
                </span>
              </td>
              <td class="py-2.5 px-3">
                <span
                  v-if="ob.applyAllWorkers"
                  class="inline-flex items-center px-2 py-0.5 rounded-md border border-status-success-border bg-status-success-bg text-status-success text-[11px]"
                >
                  全网主机 ({{ workers.length }})
                </span>
                <div v-else-if="(ob.workerIds || []).length > 0" class="flex flex-wrap gap-1">
                  <span
                    v-for="wid in ob.workerIds || []"
                    :key="wid"
                    class="px-1.5 py-0.5 rounded border border-line bg-inset/60 text-fg text-[11px]"
                  >
                    {{ workerNameById(wid) }}
                  </span>
                </div>
                <span v-else class="text-fg-muted">未挂载任何主机</span>
              </td>
              <td class="py-2.5 px-3 whitespace-nowrap align-middle">
                <div class="flex items-center h-7">
                  <Switch
                    :model-value="ob.enabled"
                    :disabled="togglingId === ob.id"
                    :aria-label="`切换全局出站 ${ob.tag} 状态`"
                    @update:model-value="toggleOutbound(ob)"
                  />
                </div>
              </td>
              <td class="py-2.5 px-3 text-right whitespace-nowrap space-x-1.5">
                <button
                  type="button"
                  class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                  @click="emit('edit', ob)"
                >
                  <Pencil class="h-3 w-3" />
                  编辑
                </button>
                <button
                  type="button"
                  class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-status-danger hover:border-status-danger-border hover:bg-status-danger-bg transition-colors"
                  @click="deleteOutbound(ob)"
                >
                  <Trash2 class="h-3 w-3" />
                  删除
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
