<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Layers,
  Pencil,
  Plus,
  QrCode,
  RotateCcw,
  Search,
  Trash2,
  Users,
  X,
} from '@lucide/vue';
import { formatBytes } from '@misub/core/utils/format-utils.js';
import { request } from '@/lib/http.js';
import { copyTextToClipboard } from '@/utils/clipboard.js';
import Select from '@/components/ui/Select.vue';
import Switch from '@/components/ui/Switch.vue';
import MoreActionsMenu from '@/components/shared/MoreActionsMenu.vue';
import { getExpiryBadge, getUsagePercent, isClientExpired, isQuotaExceeded } from './constants.js';
import type { InboundSpec, UserInboundLink, UserSpec, WorkerInfo } from './types.js';

const props = defineProps<{
  users: UserSpec[];
  inbounds: InboundSpec[];
  workers: WorkerInfo[];
  filterInboundId?: string;
}>();

const emit = defineEmits<{
  create: [];
  edit: [user: UserSpec];
  'edit-inbounds': [user: UserSpec];
  'user-qr': [user: UserSpec, link: UserInboundLink];
  'clear-inbound-filter': [];
  refresh: [];
  flash: [message: string, isError?: boolean];
}>();

const searchQuery = ref('');
const statusFilter = ref<'all' | 'active' | 'disabled' | 'expired' | 'quota'>('all');
const expandedIds = ref<Record<string, boolean>>({});
const selectedIds = ref<string[]>([]);
const togglingUserId = ref('');
const batchBusy = ref(false);

const STATUS_FILTER_OPTIONS = [
  { value: 'all', label: '全部状态' },
  { value: 'active', label: '启用中' },
  { value: 'disabled', label: '已停用' },
  { value: 'expired', label: '已过期' },
  { value: 'quota', label: '超限停用' },
];

const activeFilterInbound = computed(() => {
  if (!props.filterInboundId) return null;
  return props.inbounds.find((ib) => ib.id === props.filterInboundId) || null;
});

function workerNameById(workerId: string): string {
  return props.workers.find((w) => w.id === workerId)?.name || workerId;
}

const filteredUsers = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return props.users.filter((u) => {
    if (props.filterInboundId) {
      const hasEffective = (u.links || []).some((l) => l.inboundId === props.filterInboundId);
      const hasManual = (u.inboundIds || []).includes(props.filterInboundId);
      if (!hasEffective && !hasManual) return false;
    }
    if (q) {
      const hay = `${u.email} ${u.note || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (statusFilter.value === 'active') {
      return u.enable && !isClientExpired(u) && !isQuotaExceeded(u);
    }
    if (statusFilter.value === 'disabled') {
      return !u.enable && !isClientExpired(u) && !isQuotaExceeded(u);
    }
    if (statusFilter.value === 'expired') {
      return isClientExpired(u);
    }
    if (statusFilter.value === 'quota') {
      return isQuotaExceeded(u);
    }
    return true;
  });
});

watch(
  () => props.users,
  (list) => {
    const valid = new Set(list.map((u) => u.id));
    selectedIds.value = selectedIds.value.filter((id) => valid.has(id));
  },
);

const allSelected = computed(
  () => filteredUsers.value.length > 0 && filteredUsers.value.every((u) => selectedIds.value.includes(u.id)),
);

function toggleSelectAll() {
  if (allSelected.value) {
    const visibleSet = new Set(filteredUsers.value.map((u) => u.id));
    selectedIds.value = selectedIds.value.filter((id) => !visibleSet.has(id));
  } else {
    const next = new Set(selectedIds.value);
    for (const u of filteredUsers.value) next.add(u.id);
    selectedIds.value = Array.from(next);
  }
}

function toggleSelectId(id: string) {
  if (selectedIds.value.includes(id)) {
    selectedIds.value = selectedIds.value.filter((x) => x !== id);
  } else {
    selectedIds.value = [...selectedIds.value, id];
  }
}

function toggleExpand(id: string) {
  expandedIds.value[id] = !expandedIds.value[id];
}

async function toggleUserEnable(user: UserSpec) {
  togglingUserId.value = user.id;
  try {
    const nextEnabled = !user.enable;
    const res = await request<{ success: boolean; error?: string }>(
      `/api/agent/users/${encodeURIComponent(user.id)}/toggle`,
      { method: 'POST', body: JSON.stringify({ enabled: nextEnabled }) },
    );
    if (res.success) {
      emit('flash', `用户 ${user.email} 已${nextEnabled ? '启用' : '停用'}，并同步更新关联主机与 MiSub 节点`);
      emit('refresh');
    } else {
      emit('flash', res.error || '切换用户状态失败', true);
    }
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    togglingUserId.value = '';
  }
}

async function resetUserTraffic(user: UserSpec) {
  try {
    const reEnable = isQuotaExceeded(user) && !isClientExpired(user);
    const res = await request<{ success: boolean; error?: string }>(
      `/api/agent/users/${encodeURIComponent(user.id)}/reset-traffic`,
      { method: 'POST', body: JSON.stringify({ reEnable }) },
    );
    if (!res.success) {
      emit('flash', res.error || '重置流量失败', true);
      return;
    }
    emit(
      'flash',
      reEnable ? `已重置用户 ${user.email} 的流量并自动重新启用` : `已重置用户 ${user.email} 的流量计数`,
    );
    emit('refresh');
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  }
}

async function deleteUser(user: UserSpec) {
  try {
    const res = await request<{ success: boolean; error?: string }>(
      `/api/agent/users/${encodeURIComponent(user.id)}`,
      { method: 'DELETE' },
    );
    if (!res.success) {
      emit('flash', res.error || '删除用户失败', true);
      return;
    }
    emit('flash', `已删除用户 ${user.email}，关联入站与 MiSub 节点已同步清理`);
    emit('refresh');
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  }
}

async function runBatchAction(action: 'enable' | 'disable' | 'reset-traffic' | 'delete') {
  if (selectedIds.value.length === 0 || batchBusy.value) return;
  batchBusy.value = true;
  try {
    const res = await request<{
      success: boolean;
      updatedUsers?: UserSpec[];
      deletedIds?: string[];
      error?: string;
    }>('/api/agent/users/batch', {
      method: 'POST',
      body: JSON.stringify({ action, ids: selectedIds.value }),
    });
    if (!res.success) {
      emit('flash', res.error || '批量操作失败', true);
      return;
    }
    const okCount = action === 'delete' ? (res.deletedIds?.length ?? 0) : (res.updatedUsers?.length ?? 0);
    const labelMap: Record<typeof action, string> = {
      enable: '启用',
      disable: '停用',
      'reset-traffic': '重置流量',
      delete: '删除',
    };
    emit('flash', `已批量${labelMap[action]} ${okCount} 位用户，并同步更新节点`);
    selectedIds.value = [];
    emit('refresh');
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    batchBusy.value = false;
  }
}

async function copyShareLink(link?: string) {
  if (!link) return;
  const ok = await copyTextToClipboard(link);
  emit('flash', ok ? '节点分享链接已复制到剪贴板' : '复制失败，请手动选中复制', !ok);
}

async function copyAllLinks(user: UserSpec) {
  const links = (user.links || [])
    .map((l) => l.shareLink?.trim())
    .filter((s): s is string => Boolean(s));
  if (links.length === 0) {
    emit('flash', '该用户暂无可复制的节点链接', true);
    return;
  }
  const ok = await copyTextToClipboard(links.join('\n'));
  emit('flash', ok ? `已复制 ${links.length} 条节点链接到剪贴板` : '复制失败，请手动选中复制', !ok);
}
</script>

<template>
  <div class="space-y-3">
    <!-- Top Filter + Action Bar -->
    <div class="flex flex-wrap items-center justify-between gap-2.5">
      <div class="flex flex-wrap items-center gap-2 flex-1 min-w-0">
        <div class="relative w-full sm:w-60">
          <Search class="h-3.5 w-3.5 text-fg-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            v-model="searchQuery"
            type="text"
            placeholder="搜索用户名 / 备注..."
            class="w-full h-8 pl-8 pr-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
          />
        </div>
        <div class="w-32 shrink-0">
          <Select v-model="statusFilter" :options="STATUS_FILTER_OPTIONS" size="sm" aria-label="按用户状态筛选" />
        </div>
        <div
          v-if="filterInboundId"
          class="inline-flex h-8 items-center gap-1.5 rounded-md border border-line-strong bg-inset px-2.5 text-xs text-fg"
        >
          <span class="text-fg-muted">入站筛选:</span>
          <span class="font-medium">
            {{
              activeFilterInbound
                ? `${workerNameById(activeFilterInbound.workerId)} / ${activeFilterInbound.remark}`
                : filterInboundId
            }}
          </span>
          <button
            type="button"
            class="text-fg-muted hover:text-fg transition-colors"
            aria-label="清除入站筛选"
            @click="emit('clear-inbound-filter')"
          >
            <X class="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <button
        type="button"
        class="inline-flex h-8 px-3 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-line-strong bg-active text-xs font-semibold text-fg hover:bg-hover transition-colors"
        @click="emit('create')"
      >
        <Plus class="h-3.5 w-3.5" />
        新建用户
      </button>
    </div>

    <!-- Empty State -->
    <div
      v-if="filteredUsers.length === 0"
      class="py-12 px-4 flex flex-col items-center justify-center text-center gap-3 rounded-md border border-line bg-elevated-card"
    >
      <div class="h-10 w-10 rounded-full border border-line bg-inset flex items-center justify-center text-fg-muted">
        <Users class="h-5 w-5" />
      </div>
      <div class="space-y-1 max-w-md">
        <p class="text-sm font-medium text-fg">
          {{ users.length === 0 ? '尚未创建全局用户' : '没有符合当前筛选条件的用户' }}
        </p>
        <p class="text-xs text-fg-muted leading-relaxed">
          {{
            users.length === 0
              ? '用户与入站完全解耦：可统一设置总流量配额与到期时间，并按需授权多台主机上的任意入站节点。'
              : '可尝试清空搜索词、切换状态筛选或清除入站过滤。'
          }}
        </p>
      </div>
      <button
        v-if="users.length === 0"
        type="button"
        class="inline-flex h-8 px-3.5 items-center gap-1.5 rounded-md border border-line-strong bg-active text-xs font-semibold text-fg hover:bg-hover transition-colors"
        @click="emit('create')"
      >
        <Plus class="h-3.5 w-3.5" />
        创建第一位用户
      </button>
    </div>

    <div v-else class="space-y-2.5">
      <!-- Contextual Batch Toolbar -->
      <div
        v-if="selectedIds.length > 0"
        class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line-strong bg-inset/70 px-3 py-2 text-xs"
      >
        <span class="font-medium text-fg">已选 {{ selectedIds.length }} 位用户</span>
        <div class="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center justify-center rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
            :disabled="batchBusy"
            @click="runBatchAction('enable')"
          >
            批量启用
          </button>
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center justify-center rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
            :disabled="batchBusy"
            @click="runBatchAction('disable')"
          >
            批量停用
          </button>
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center justify-center rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-50"
            :disabled="batchBusy"
            @click="runBatchAction('reset-traffic')"
          >
            批量重置流量
          </button>
          <button
            type="button"
            class="inline-flex h-7 px-2.5 items-center justify-center rounded-md border border-line bg-transparent text-xs font-medium text-status-danger hover:border-status-danger-border hover:bg-status-danger-bg transition-colors disabled:opacity-50"
            :disabled="batchBusy"
            @click="runBatchAction('delete')"
          >
            批量删除
          </button>
          <button
            type="button"
            class="inline-flex h-7 px-2 items-center justify-center rounded-md text-xs text-fg-muted hover:text-fg transition-colors"
            @click="selectedIds = []"
          >
            取消选择
          </button>
        </div>
      </div>

      <!-- Expandable Global Users Table -->
      <div class="rounded-md border border-line bg-elevated-card overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs border-collapse">
            <thead>
              <tr class="border-b border-line bg-inset/60 text-[11px] text-fg-muted">
                <th class="w-16 py-2.5 px-3 font-medium whitespace-nowrap">
                  <input
                    type="checkbox"
                    :checked="allSelected"
                    aria-label="全选用户"
                    class="h-3.5 w-3.5 rounded border-line bg-inset accent-emerald-500 align-middle cursor-pointer"
                    @change="toggleSelectAll"
                  />
                </th>
                <th class="py-2.5 px-2 font-medium whitespace-nowrap">状态</th>
                <th class="py-2.5 px-3 font-medium">用户</th>
                <th class="py-2.5 px-3 font-medium whitespace-nowrap">授权入站</th>
                <th class="py-2.5 px-3 font-medium min-w-[200px]">共享流量 / 配额</th>
                <th class="py-2.5 px-3 font-medium whitespace-nowrap">到期</th>
                <th class="py-2.5 px-3 font-medium whitespace-nowrap">订阅同步</th>
                <th class="py-2.5 px-3 font-medium text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="u in filteredUsers" :key="u.id">
                <tr
                  class="border-b border-line/60 last:border-b-0 hover:bg-hover/40 transition-colors"
                  :class="u.enable ? '' : 'opacity-70'"
                >
                  <td class="py-2.5 px-3 whitespace-nowrap">
                    <div class="inline-flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        :checked="selectedIds.includes(u.id)"
                        :aria-label="`选择用户 ${u.email}`"
                        class="h-3.5 w-3.5 rounded border-line bg-inset accent-emerald-500 shrink-0 cursor-pointer"
                        @change="toggleSelectId(u.id)"
                      />
                      <button
                        type="button"
                        class="inline-flex h-6 w-6 items-center justify-center rounded border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                        :aria-label="`${expandedIds[u.id] ? '收起' : '展开'} ${u.email} 节点链接`"
                        @click="toggleExpand(u.id)"
                      >
                        <ChevronDown v-if="expandedIds[u.id]" class="h-3.5 w-3.5" />
                        <ChevronRight v-else class="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </td>

                  <td class="py-2.5 px-2 whitespace-nowrap">
                    <div class="inline-flex items-center gap-2">
                      <Switch
                        :model-value="u.enable"
                        :disabled="togglingUserId === u.id"
                        :aria-label="`切换用户 ${u.email} 启停状态`"
                        @update:model-value="toggleUserEnable(u)"
                      />
                      <span
                        class="inline-flex items-center px-2 py-0.5 rounded-md border text-[11px] font-medium"
                        :class="
                          isQuotaExceeded(u) || isClientExpired(u)
                            ? 'bg-status-danger-bg text-status-danger border-status-danger-border'
                            : u.enable
                              ? 'bg-status-success-bg text-status-success border-status-success-border'
                              : 'bg-hover text-fg-muted border-line'
                        "
                      >
                        {{
                          isQuotaExceeded(u)
                            ? '超限停用'
                            : isClientExpired(u)
                              ? '已过期'
                              : u.enable
                                ? '启用中'
                                : '已停用'
                        }}
                      </span>
                    </div>
                  </td>

                  <td class="py-2.5 px-3 min-w-[160px]">
                    <div class="flex flex-col gap-0.5">
                      <div class="inline-flex items-center gap-1.5 flex-wrap">
                        <button
                          type="button"
                          class="font-semibold text-fg hover:underline text-left"
                          @click="toggleExpand(u.id)"
                        >
                          {{ u.email }}
                        </button>
                        <span
                          v-if="u.online"
                          class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-status-success-border bg-status-success-bg text-status-success text-[10px] font-medium"
                          :title="(u.onlineWorkers || []).length > 0 ? `活跃主机: ${(u.onlineWorkers || []).join(', ')}` : '当前在线'"
                        >
                          <span class="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                          在线{{ (u.onlineWorkers || []).length > 1 ? ` · ${u.onlineWorkers?.length}` : '' }}
                        </span>
                        <span
                          v-if="(u.maxOnlineIps || 0) > 0"
                          class="px-1.5 py-0.5 rounded border border-line bg-hover text-fg-muted font-mono text-[10px]"
                          :title="`全网限制同时在线 IP 数 ≤ ${u.maxOnlineIps} 个`"
                        >
                          ≤ {{ u.maxOnlineIps }} IP
                        </span>
                      </div>
                      <span v-if="u.note" class="text-[11px] text-fg-muted truncate max-w-[240px]">
                        {{ u.note }}
                      </span>
                    </div>
                  </td>

                  <td class="py-2.5 px-3 whitespace-nowrap">
                    <button
                      type="button"
                      class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-line bg-inset/60 text-xs font-mono text-fg hover:border-line-strong hover:bg-hover transition-colors"
                      title="点击编辑该用户的入站授权范围"
                      @click="emit('edit-inbounds', u)"
                    >
                      <Layers class="h-3 w-3 text-fg-muted" />
                      <span>
                        {{
                          u.inboundScope === 'all'
                            ? `全部 · ${(u.links || []).length}`
                            : u.inboundScope === 'workers'
                              ? `按主机 · ${(u.links || []).length}`
                              : u.inboundScope === 'protocols'
                                ? `按协议 · ${(u.links || []).length}`
                                : `${(u.links || []).length} 个入站`
                        }}
                      </span>
                    </button>
                  </td>

                  <td class="py-2.5 px-3">
                    <div class="flex items-center justify-between gap-2 text-[11px] font-mono">
                      <span class="text-fg">
                        ↑ {{ formatBytes(u.up || 0) }} / ↓ {{ formatBytes(u.down || 0) }}
                      </span>
                      <span class="text-fg-muted">
                        {{
                          u.totalGB > 0
                            ? `${formatBytes((u.up || 0) + (u.down || 0))} / ${formatBytes(u.totalGB)}`
                            : `共 ${formatBytes((u.up || 0) + (u.down || 0))} · 不限`
                        }}
                      </span>
                    </div>
                    <div v-if="u.totalGB > 0" class="mt-1 h-1.5 w-full rounded-full bg-line overflow-hidden">
                      <div
                        class="h-full rounded-full transition-all"
                        :class="
                          getUsagePercent(u) >= 100
                            ? 'bg-rose-500'
                            : getUsagePercent(u) >= 80
                              ? 'bg-amber-500'
                              : 'bg-emerald-500'
                        "
                        :style="{ width: `${getUsagePercent(u)}%` }"
                      />
                    </div>
                    <div v-if="(u.resetDay || 0) > 0" class="mt-1 text-[10px] text-fg-muted font-mono">
                      每月 {{ u.resetDay }} 日重置流量
                    </div>
                  </td>

                  <td class="py-2.5 px-3 whitespace-nowrap">
                    <span
                      :class="getExpiryBadge(u.expiryTime).cls"
                      class="px-2 py-0.5 rounded-md text-[11px]"
                      :title="u.expiryTime > 0 ? new Date(u.expiryTime).toLocaleString() : '永不过期'"
                    >
                      {{ getExpiryBadge(u.expiryTime).label }}
                    </span>
                  </td>

                  <td class="py-2.5 px-3 whitespace-nowrap">
                    <span :class="u.subSync ? 'text-fg font-medium' : 'text-fg-muted'">
                      {{ u.subSync ? '已开启' : '未开启' }}
                    </span>
                  </td>

                  <td class="py-2.5 px-3 text-right whitespace-nowrap">
                    <div class="inline-flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                        @click="emit('edit', u)"
                      >
                        <Pencil class="h-3 w-3" />
                        编辑
                      </button>
                      <MoreActionsMenu
                        trigger-class="h-7 w-7 border-line"
                        menu-width-class="w-40"
                        :aria-label="`用户 ${u.email} 更多操作`"
                      >
                        <template #menu="{ close }">
                          <button
                            type="button"
                            class="w-full px-3 py-2 rounded text-left text-xs flex items-center gap-2 text-fg-muted hover:bg-hover hover:text-fg transition-colors"
                            @click="
                              close();
                              emit('edit-inbounds', u);
                            "
                          >
                            <Layers class="h-3.5 w-3.5 shrink-0" />
                            管理授权入站
                          </button>
                          <button
                            type="button"
                            class="w-full px-3 py-2 rounded text-left text-xs flex items-center gap-2 text-fg-muted hover:bg-hover hover:text-fg transition-colors"
                            @click="
                              close();
                              copyAllLinks(u);
                            "
                          >
                            <Copy class="h-3.5 w-3.5 shrink-0" />
                            复制全部链接
                          </button>
                          <button
                            type="button"
                            class="w-full px-3 py-2 rounded text-left text-xs flex items-center gap-2 text-fg-muted hover:bg-hover hover:text-fg transition-colors"
                            @click="
                              close();
                              resetUserTraffic(u);
                            "
                          >
                            <RotateCcw class="h-3.5 w-3.5 shrink-0" />
                            重置用户流量
                          </button>
                          <div class="my-1 border-t border-line" />
                          <button
                            type="button"
                            class="w-full px-3 py-2 rounded text-left text-xs flex items-center gap-2 text-status-danger hover:bg-status-danger-bg transition-colors"
                            @click="
                              close();
                              deleteUser(u);
                            "
                          >
                            <Trash2 class="h-3.5 w-3.5 shrink-0" />
                            删除用户
                          </button>
                        </template>
                      </MoreActionsMenu>
                    </div>
                  </td>
                </tr>

                <!-- Expanded Authorized Inbounds & Share Links -->
                <tr v-if="expandedIds[u.id]" class="border-b border-line bg-inset/30">
                  <td colspan="8" class="p-0">
                    <div
                      v-if="(u.links || []).length === 0"
                      class="px-10 py-3 flex items-center justify-between gap-3 text-xs text-fg-muted"
                    >
                      <span>该用户尚未授权任何入站，点击右侧按钮勾选分配主机与入站。</span>
                      <button
                        type="button"
                        class="inline-flex h-7 px-2.5 items-center gap-1 rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                        @click="emit('edit-inbounds', u)"
                      >
                        <Layers class="h-3 w-3" />
                        分配入站
                      </button>
                    </div>

                    <div v-else class="px-4 py-2.5">
                      <div class="rounded-md border border-line/70 bg-surface/60 overflow-x-auto">
                        <table class="w-full text-left text-xs border-collapse">
                          <thead>
                            <tr class="border-b border-line/70 bg-inset/50 text-[11px] text-fg-muted">
                              <th class="py-2 px-3 font-medium">主机</th>
                              <th class="py-2 px-3 font-medium">入站名称</th>
                              <th class="py-2 px-3 font-medium">协议 / 端口</th>
                              <th class="py-2 px-3 font-medium">入站状态</th>
                              <th class="py-2 px-3 font-medium text-right">节点链接</th>
                            </tr>
                          </thead>
                          <tbody>
                            <tr
                              v-for="link in u.links || []"
                              :key="link.inboundId"
                              class="border-b border-line/40 last:border-0 hover:bg-hover/40 transition-colors"
                            >
                              <td class="py-2 px-3 font-medium text-fg whitespace-nowrap">
                                {{ link.workerName }}
                              </td>
                              <td class="py-2 px-3 text-fg">
                                {{ link.remark }}
                              </td>
                              <td class="py-2 px-3 whitespace-nowrap font-mono">
                                <span class="px-1.5 py-0.5 rounded border border-line bg-hover text-fg uppercase text-[11px]">
                                  {{ link.protocol }}
                                </span>
                                <span class="ml-1.5 text-fg-muted">:{{ link.port }}</span>
                              </td>
                              <td class="py-2 px-3 whitespace-nowrap">
                                <span
                                  class="inline-flex items-center px-2 py-0.5 rounded-md border text-[11px]"
                                  :class="
                                    link.enabled
                                      ? 'bg-status-success-bg text-status-success border-status-success-border'
                                      : 'bg-hover text-fg-muted border-line'
                                  "
                                >
                                  {{ link.enabled ? '运行中' : '已停用' }}
                                </span>
                              </td>
                              <td class="py-2 px-3 text-right whitespace-nowrap">
                                <div class="inline-flex items-center justify-end gap-1">
                                  <button
                                    v-if="link.shareLink"
                                    type="button"
                                    class="inline-flex h-7 w-7 items-center justify-center rounded-md border border-line bg-transparent text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                                    title="查看二维码"
                                    aria-label="查看二维码"
                                    @click="emit('user-qr', u, link)"
                                  >
                                    <QrCode class="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    class="inline-flex h-7 px-2.5 items-center justify-center gap-1 rounded-md border border-line bg-transparent text-xs text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors disabled:opacity-40"
                                    :disabled="!link.shareLink"
                                    @click="copyShareLink(link.shareLink)"
                                  >
                                    <Copy class="h-3 w-3" />
                                    复制链接
                                  </button>
                                </div>
                              </td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>
