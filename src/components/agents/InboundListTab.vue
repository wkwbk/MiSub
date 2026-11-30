<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ChevronDown, ChevronRight, Layers, Plus, QrCode } from '@lucide/vue';
import { formatBytes } from '@misub/core/utils/format-utils.js';
import { request } from '@/lib/http.js';
import { copyTextToClipboard } from '@/utils/clipboard.js';
import Switch from '@/components/ui/Switch.vue';
import { getExpiryBadge, getUsagePercent, isClientExpired, isQuotaExceeded } from './constants.js';
import type { ClientSpec, InboundSpec, WorkerInfo } from './types.js';

const props = defineProps<{
  inbounds: InboundSpec[];
  workers: WorkerInfo[];
  expandedIds: Record<string, boolean>;
}>();

const emit = defineEmits<{
  'toggle-expand': [id: string];
  create: [];
  edit: [ib: InboundSpec];
  clone: [ib: InboundSpec];
  'client-qr': [ib: InboundSpec, client: ClientSpec];
  refresh: [];
  flash: [message: string, isError?: boolean];
}>();

const togglingInboundId = ref('');
const selectedIds = ref<string[]>([]);
const batchBusy = ref(false);

watch(
  () => props.inbounds,
  (list) => {
    const valid = new Set(list.map((ib) => ib.id));
    selectedIds.value = selectedIds.value.filter((id) => valid.has(id));
  },
);

const allSelected = computed(
  () => props.inbounds.length > 0 && selectedIds.value.length === props.inbounds.length,
);

function toggleSelectAll() {
  if (allSelected.value) {
    selectedIds.value = [];
  } else {
    selectedIds.value = props.inbounds.map((ib) => ib.id);
  }
}

function toggleSelectId(id: string) {
  if (selectedIds.value.includes(id)) {
    selectedIds.value = selectedIds.value.filter((x) => x !== id);
  } else {
    selectedIds.value = [...selectedIds.value, id];
  }
}

async function runBatchAction(action: 'enable' | 'disable' | 'delete') {
  if (selectedIds.value.length === 0 || batchBusy.value) return;
  batchBusy.value = true;
  try {
    const res = await request<{
      success: boolean;
      updatedInbounds?: InboundSpec[];
      deletedIds?: string[];
      errors?: string[];
      error?: string;
    }>('/api/agent/inbounds/batch', {
      method: 'POST',
      body: JSON.stringify({ action, ids: selectedIds.value }),
    });
    if (!res.success) {
      emit('flash', res.error || '批量操作失败', true);
      return;
    }
    const okCount = action === 'delete' ? (res.deletedIds?.length ?? 0) : (res.updatedInbounds?.length ?? 0);
    const label = action === 'enable' ? '启用' : action === 'disable' ? '停用' : '删除';
    if (res.errors && res.errors.length > 0) {
      emit('flash', `已${label} ${okCount} 条入站；部分跳过：${res.errors.join('；')}`, true);
    } else {
      emit('flash', `已批量${label} ${okCount} 条入站，并同步更新 MiSub 节点`);
    }
    selectedIds.value = [];
    emit('refresh');
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    batchBusy.value = false;
  }
}

function workerNameById(workerId?: string): string {
  if (!workerId) return '';
  return props.workers.find((w) => w.id === workerId)?.name || workerId;
}

async function toggleInboundEnable(ib: InboundSpec) {
  togglingInboundId.value = ib.id;
  try {
    const nextEnabled = !ib.enabled;
    const res = await request<{ success: boolean; error?: string }>(
      `/api/agent/inbounds/${encodeURIComponent(ib.id)}/toggle`,
      { method: 'POST', body: JSON.stringify({ enabled: nextEnabled }) },
    );
    if (res.success) {
      emit('flash', `已${nextEnabled ? '启用' : '停用'}入站「${ib.remark}」，并同步更新 MiSub 节点`);
      emit('refresh');
    } else {
      emit('flash', res.error || '切换入站状态失败', true);
    }
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    togglingInboundId.value = '';
  }
}

async function resetInboundTraffic(ib: InboundSpec) {
  try {
    await request(`/api/agent/inbounds/${encodeURIComponent(ib.id)}/reset-traffic`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    emit('flash', `已重置入站「${ib.remark}」及旗下所有用户的流量计数`);
    emit('refresh');
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  }
}

async function deleteInbound(id: string) {
  try {
    await request(`/api/agent/inbounds/${encodeURIComponent(id)}`, { method: 'DELETE' });
    emit('flash', `已删除入站 ${id}，主机配置与 MiSub 节点已同步清理`);
    emit('refresh');
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  }
}

async function toggleClientEnable(ib: InboundSpec, client: ClientSpec) {
  if (!client.id) return;
  try {
    const res = await request<{ success: boolean }>(
      `/api/agent/inbounds/${encodeURIComponent(ib.id)}/clients/${encodeURIComponent(client.id)}`,
      { method: 'PUT', body: JSON.stringify({ ...client, enable: !client.enable }) },
    );
    if (res.success) {
      emit('flash', `用户 ${client.email} 已${!client.enable ? '启用' : '停用'}，并同步更新 MiSub 节点`);
      emit('refresh');
    }
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  }
}

async function deleteSingleClient(ib: InboundSpec, client: ClientSpec) {
  if (!client.id) return;
  try {
    await request(`/api/agent/inbounds/${encodeURIComponent(ib.id)}/clients/${encodeURIComponent(client.id)}`, {
      method: 'DELETE',
    });
    emit('flash', `已删除用户 ${client.email}`);
    emit('refresh');
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  }
}

async function resetClientTraffic(ib: InboundSpec, client: ClientSpec) {
  if (!client.id) return;
  try {
    const reEnable = isQuotaExceeded(client) && !isClientExpired(client);
    await request(
      `/api/agent/inbounds/${encodeURIComponent(ib.id)}/clients/${encodeURIComponent(client.id)}/reset-traffic`,
      { method: 'POST', body: JSON.stringify({ reEnable }) },
    );
    emit(
      'flash',
      reEnable ? `已重置用户 ${client.email} 的流量并自动重新启用` : `已重置用户 ${client.email} 的流量计数`,
    );
    emit('refresh');
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  }
}

async function copyShareLink(link?: string) {
  if (!link) return;
  const ok = await copyTextToClipboard(link);
  emit('flash', ok ? '节点分享链接已复制到剪贴板' : '复制失败，请手动选中复制', !ok);
}
</script>

<template>
  <div class="space-y-3">
    <div
      v-if="inbounds.length === 0"
      class="py-12 px-4 flex flex-col items-center justify-center text-center gap-3"
    >
      <div class="h-10 w-10 rounded-full border border-line bg-inset flex items-center justify-center text-fg-muted">
        <Layers class="h-5 w-5" />
      </div>
      <div class="space-y-1 max-w-md">
        <p class="text-sm font-medium text-fg">当前主机尚未配置入站</p>
        <p class="text-xs text-fg-muted leading-relaxed">
          支持 VLESS / VMess / Trojan / Shadowsocks / Hysteria2 / TUIC v5，保存后将下发给主机并自动同步节点至 MiSub。
        </p>
      </div>
      <button
        type="button"
        class="inline-flex h-8 px-3.5 items-center gap-1.5 rounded-md border border-line-strong bg-active text-xs font-semibold text-fg hover:bg-hover transition-colors"
        @click="emit('create')"
      >
        <Plus class="h-3.5 w-3.5" />
        创建第一个入站
      </button>
    </div>

    <div v-else class="space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-inset/50 px-3 py-2 text-xs">
        <label class="inline-flex items-center gap-2 cursor-pointer text-fg-muted select-none">
          <input
            type="checkbox"
            :checked="allSelected"
            class="h-3.5 w-3.5 rounded border-line bg-inset accent-emerald-500"
            @change="toggleSelectAll"
          />
          <span>
            全选入站
            <template v-if="selectedIds.length > 0">（已选 {{ selectedIds.length }} 项）</template>
          </span>
        </label>
        <div v-if="selectedIds.length > 0" class="flex flex-wrap items-center gap-1.5">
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
            class="inline-flex h-7 px-2.5 items-center justify-center rounded-md border border-line bg-transparent text-xs font-medium text-status-danger hover:border-status-danger-border hover:bg-status-danger-bg transition-colors disabled:opacity-50"
            :disabled="batchBusy"
            @click="runBatchAction('delete')"
          >
            批量删除
          </button>
        </div>
      </div>

      <div
        v-for="ib in inbounds"
        :key="ib.id"
        class="rounded-md border border-line bg-elevated-card overflow-hidden transition-opacity"
        :class="ib.enabled ? '' : 'opacity-70'"
      >
        <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 text-xs">
          <div class="flex items-center gap-2 flex-wrap">
            <input
              type="checkbox"
              :checked="selectedIds.includes(ib.id)"
              :aria-label="`选择入站 ${ib.remark}`"
              class="h-3.5 w-3.5 rounded border-line bg-inset accent-emerald-500 shrink-0"
              @change="toggleSelectId(ib.id)"
            />
            <button
              type="button"
              class="inline-flex h-6 w-6 items-center justify-center rounded-md border border-line text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
              @click="emit('toggle-expand', ib.id)"
            >
              <ChevronDown v-if="expandedIds[ib.id]" class="h-3.5 w-3.5" />
              <ChevronRight v-else class="h-3.5 w-3.5" />
            </button>
            <Switch
              :model-value="ib.enabled"
              :disabled="togglingInboundId === ib.id"
              :aria-label="`切换入站 ${ib.remark} 启停状态`"
              @update:model-value="toggleInboundEnable(ib)"
            />
            <span class="font-semibold text-fg">{{ ib.remark }}</span>
            <span
              v-if="!ib.enabled"
              class="px-1.5 py-0.5 rounded-md border border-line bg-hover text-fg-muted text-[10px]"
            >
              已停用
            </span>
            <span class="px-2 py-0.5 rounded-md border border-line bg-hover text-fg uppercase font-mono text-[11px]">
              {{ ib.protocol }}
            </span>
            <span
              v-if="ib.protocol === 'hysteria2' || ib.protocol === 'tuic'"
              class="px-2 py-0.5 rounded-md border border-line bg-transparent text-fg-muted uppercase font-mono text-[11px]"
            >
              UDP QUIC · TLS{{ ib.streamSettings?.tlsSettings?.allowInsecure ? ' (自签)' : '' }}
            </span>
            <span
              v-else-if="ib.protocol === 'anytls'"
              class="px-2 py-0.5 rounded-md border border-line bg-transparent text-fg-muted uppercase font-mono text-[11px]"
            >
              AnyTLS · TCP TLS
            </span>
            <span
              v-else-if="ib.protocol !== 'shadowsocks'"
              class="px-2 py-0.5 rounded-md border border-line bg-transparent text-fg-muted uppercase font-mono text-[11px]"
            >
              {{ ib.streamSettings?.network || 'tcp' }} · {{ ib.streamSettings?.security || 'none' }}
            </span>
            <span v-else class="px-2 py-0.5 rounded-md border border-line bg-transparent text-fg-muted font-mono text-[11px]">
              {{ ib.method }}
            </span>
            <span
              v-if="ib.sniMux"
              class="px-2 py-0.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-mono text-[11px]"
              title="已启用 TCP SNI 多路复用，可共享 443 端口"
            >
              SNI 复用
            </span>
            <span
              v-if="ib.protocol === 'hysteria2' && ib.hysteria2Settings?.portHopping"
              class="px-2 py-0.5 rounded-md border border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400 font-mono text-[11px]"
              title="已配置 Hysteria2 UDP 端口跳跃"
            >
              跳跃 {{ ib.hysteria2Settings.portHopping }}
            </span>
            <span
              v-if="ib.relayTargetWorkerId"
              class="px-2 py-0.5 rounded-md border border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-400 font-mono text-[11px]"
            >
              中转 → {{ workerNameById(ib.relayTargetWorkerId) }}
            </span>
            <span class="text-fg-muted">:{{ ib.port }}</span>
            <span
              v-if="ib.shareHost || (ib.sharePort && ib.sharePort > 0)"
              class="px-2 py-0.5 rounded-md border border-line bg-hover text-fg-muted font-mono text-[11px]"
            >
              分享 → {{ ib.shareHost || '主机地址' }}:{{ ib.sharePort || ib.port }}
            </span>
            <span class="text-fg-muted">
              · 用户 {{ (ib.clients || []).filter((c) => c.enable && !isClientExpired(c)).length }}/{{ (ib.clients || []).length }}
            </span>
            <span
              v-if="(ib.onlineCount || 0) > 0"
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-status-success-border bg-status-success-bg text-status-success font-mono text-[11px]"
            >
              <span class="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
              在线 {{ ib.onlineCount }}
            </span>
            <span class="px-2 py-0.5 rounded-md border border-line bg-transparent text-fg font-mono text-[11px]">
              ↑ {{ formatBytes(ib.up || 0) }} / ↓ {{ formatBytes(ib.down || 0) }}
            </span>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
              @click="resetInboundTraffic(ib)"
            >
              重置流量
            </button>
            <button
              type="button"
              class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
              @click="emit('clone', ib)"
            >
              克隆
            </button>
            <button
              type="button"
              class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
              @click="emit('edit', ib)"
            >
              编辑 / 加用户
            </button>
            <button
              type="button"
              class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-status-danger hover:border-status-danger-border hover:bg-status-danger-bg transition-colors"
              @click="deleteInbound(ib.id)"
            >
              删除
            </button>
          </div>
        </div>

        <!-- Expanded Clients Table -->
        <div v-if="expandedIds[ib.id]" class="border-t border-line bg-surface/40 overflow-x-auto">
          <div v-if="(ib.clients || []).length === 0" class="px-4 py-3 text-xs text-fg-muted">
            暂无用户记录，点击右上角「编辑 / 加用户」即可添加或迁移 Client。
          </div>
          <table v-else class="w-full text-left text-xs border-collapse">
            <thead>
              <tr class="border-b border-line bg-inset/50 text-fg-muted">
                <th class="py-2 px-3 font-medium">用户备注 (Email)</th>
                <th class="py-2 px-3 font-medium">状态</th>
                <th class="py-2 px-3 font-medium min-w-[210px]">流量 (上行 / 下行 / 配额)</th>
                <th class="py-2 px-3 font-medium">到期状态</th>
                <th class="py-2 px-3 font-medium">MiSub 同步</th>
                <th class="py-2 px-3 font-medium text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in ib.clients || []" :key="c.id || c.email" class="border-b border-line/50 last:border-0 hover:bg-hover/40 transition-colors">
                <td class="py-2.5 px-3 font-medium text-fg">
                  <div class="inline-flex items-center gap-1.5 flex-wrap">
                    <span>{{ c.email }}</span>
                    <span
                      v-if="c.online"
                      class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-status-success-border bg-status-success-bg text-status-success text-[10px] font-medium"
                    >
                      <span class="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                      在线
                    </span>
                    <span
                      v-if="(c.maxOnlineIps || 0) > 0"
                      class="px-1.5 py-0.5 rounded border border-line bg-hover text-fg-muted font-mono text-[10px]"
                      :title="`限制同时在线 IP 数 ≤ ${c.maxOnlineIps} 个`"
                    >
                      ≤ {{ c.maxOnlineIps }} IP
                    </span>
                  </div>
                </td>
                <td class="py-2.5 px-3 whitespace-nowrap">
                  <span
                    class="inline-flex items-center px-2 py-0.5 rounded-md border text-[11px] font-medium"
                    :class="
                      isQuotaExceeded(c) || isClientExpired(c)
                        ? 'bg-status-danger-bg text-status-danger border-status-danger-border'
                        : c.enable
                          ? 'bg-status-success-bg text-status-success border-status-success-border'
                          : 'bg-hover text-fg-muted border-line'
                    "
                  >
                    {{
                      isQuotaExceeded(c)
                        ? '超限停用'
                        : isClientExpired(c)
                          ? '已过期'
                          : c.enable
                            ? '启用中'
                            : '已停用'
                    }}
                  </span>
                </td>
                <td class="py-2.5 px-3">
                  <div class="flex items-center justify-between gap-2 text-[11px] font-mono">
                    <span class="text-fg">
                      ↑ {{ formatBytes(c.up || 0) }} / ↓ {{ formatBytes(c.down || 0) }}
                    </span>
                    <span class="text-fg-muted">
                      {{ c.totalGB > 0 ? `${formatBytes((c.up || 0) + (c.down || 0))} / ${formatBytes(c.totalGB)}` : `共 ${formatBytes((c.up || 0) + (c.down || 0))} · 不限` }}
                    </span>
                  </div>
                  <div v-if="c.totalGB > 0" class="mt-1 h-1.5 w-full rounded-full bg-line overflow-hidden">
                    <div
                      class="h-full rounded-full transition-all"
                      :class="
                        getUsagePercent(c) >= 100
                          ? 'bg-rose-500'
                          : getUsagePercent(c) >= 80
                            ? 'bg-amber-500'
                            : 'bg-emerald-500'
                      "
                      :style="{ width: `${getUsagePercent(c)}%` }"
                    />
                  </div>
                  <div v-if="(c.resetDay || 0) > 0" class="mt-1 text-[10px] text-fg-muted font-mono">
                    每月 {{ c.resetDay }} 日重置流量
                  </div>
                </td>
                <td class="py-2.5 px-3 whitespace-nowrap">
                  <span
                    :class="getExpiryBadge(c.expiryTime).cls"
                    class="px-2 py-0.5 rounded-md text-[11px]"
                    :title="c.expiryTime > 0 ? new Date(c.expiryTime).toLocaleString() : '永不过期'"
                  >
                    {{ getExpiryBadge(c.expiryTime).label }}
                  </span>
                </td>
                <td class="py-2.5 px-3 whitespace-nowrap">
                  <span :class="c.subSync ? 'text-fg font-medium' : 'text-fg-muted'">
                    {{ c.subSync ? '已开启' : '未开启' }}
                  </span>
                </td>
                <td class="py-2.5 px-3 text-right whitespace-nowrap space-x-1.5">
                  <button
                    v-if="c.shareLink"
                    type="button"
                    class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                    @click="emit('client-qr', ib, c)"
                  >
                    <QrCode class="h-3 w-3" />
                    二维码
                  </button>
                  <button
                    type="button"
                    class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                    @click="copyShareLink(c.shareLink)"
                  >
                    复制链接
                  </button>
                  <button
                    type="button"
                    class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                    @click="resetClientTraffic(ib, c)"
                  >
                    重置流量
                  </button>
                  <button
                    type="button"
                    class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted hover:border-line-strong hover:bg-hover hover:text-fg transition-colors"
                    @click="toggleClientEnable(ib, c)"
                  >
                    {{ c.enable ? '停用' : '启用' }}
                  </button>
                  <button
                    type="button"
                    class="inline-flex h-7 px-2.5 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-transparent text-xs font-medium text-status-danger hover:border-status-danger-border hover:bg-status-danger-bg transition-colors"
                    @click="deleteSingleClient(ib, c)"
                  >
                    删除
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>
