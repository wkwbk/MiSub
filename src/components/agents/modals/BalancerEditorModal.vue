<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { request } from '@/lib/http.js';
import Modal from '@/components/ui/Modal.vue';
import Select from '@/components/ui/Select.vue';
import Switch from '@/components/ui/Switch.vue';
import { BALANCER_STRATEGY_OPTIONS, formatPublicHost, splitCommaList } from '../constants.js';
import type { BalancerSpec, GlobalOutboundSpec, WorkerInfo } from '../types.js';

const props = defineProps<{
  show: boolean;
  editingBalancer: BalancerSpec | null;
  workers: WorkerInfo[];
  globalOutbounds: GlobalOutboundSpec[];
  hideIp?: boolean;
}>();

const emit = defineEmits<{
  'update:show': [value: boolean];
  saved: [message: string];
  flash: [message: string, isError?: boolean];
}>();

const saving = ref(false);

const form = reactive({
  enabled: true,
  tag: '',
  remark: '',
  strategy: 'leastPing' as BalancerSpec['strategy'],
  selectorText: '',
  fallbackTag: 'direct',
  applyAllWorkers: true,
  workerIds: [] as string[],
});

const fallbackOptions = computed(() => {
  const opts = [
    { value: '', label: '不设置回退' },
    { value: 'direct', label: 'direct (直连)' },
    { value: 'blocked', label: 'blocked (拦截)' },
  ];
  for (const ob of props.globalOutbounds) {
    if (ob.tag !== form.tag.trim()) {
      opts.push({ value: ob.tag, label: `${ob.tag} (${ob.protocol})` });
    }
  }
  return opts;
});

function initForm() {
  const b = props.editingBalancer;
  if (b) {
    form.enabled = b.enabled !== false;
    form.tag = b.tag || '';
    form.remark = b.remark || '';
    form.strategy = b.strategy || 'random';
    form.selectorText = (b.selector || []).join(', ');
    form.fallbackTag = b.fallbackTag || '';
    form.applyAllWorkers = Boolean(b.applyAllWorkers);
    form.workerIds = [...(b.workerIds || [])];
    return;
  }
  form.enabled = true;
  form.tag = '';
  form.remark = '';
  form.strategy = 'leastPing';
  form.selectorText = '';
  form.fallbackTag = 'direct';
  form.applyAllWorkers = true;
  form.workerIds = [];
}

watch(
  () => props.show,
  (open) => {
    if (open) initForm();
  },
);

function appendSelectorTag(tag: string) {
  const list = splitCommaList(form.selectorText);
  if (!list.includes(tag)) {
    list.push(tag);
    form.selectorText = list.join(', ');
  }
}

function toggleWorker(id: string) {
  if (form.workerIds.includes(id)) {
    form.workerIds = form.workerIds.filter((x) => x !== id);
  } else {
    form.workerIds = [...form.workerIds, id];
  }
}

async function submitBalancer() {
  const selector = splitCommaList(form.selectorText);
  if (!form.tag.trim()) {
    emit('flash', '请填写负载均衡器 Tag', true);
    return;
  }
  if (selector.length === 0) {
    emit('flash', '请至少填写一个出站 Tag 前缀选择器', true);
    return;
  }
  saving.value = true;
  try {
    const editId = props.editingBalancer?.id;
    const url = editId ? `/api/agent/balancers/${encodeURIComponent(editId)}` : '/api/agent/balancers';
    const method = editId ? 'PUT' : 'POST';
    const res = await request<{ success: boolean; error?: string }>(url, {
      method,
      body: JSON.stringify({
        enabled: form.enabled,
        tag: form.tag.trim(),
        remark: form.remark.trim(),
        strategy: form.strategy,
        selector,
        fallbackTag: form.fallbackTag.trim(),
        applyAllWorkers: form.applyAllWorkers,
        workerIds: form.applyAllWorkers ? [] : form.workerIds,
      }),
    });
    if (res.success) {
      emit('update:show', false);
      emit('saved', editId ? '已更新负载均衡器并同步主机配置' : '已创建负载均衡器并同步主机配置');
    } else {
      emit('flash', res.error || '保存负载均衡器失败', true);
    }
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <Modal
    :show="show"
    size="xl"
    :confirm-text="saving ? '保存中...' : '保存并同步主机'"
    :confirm-loading="saving"
    :close-on-confirm="false"
    cancel-text="取消"
    @update:show="(val) => emit('update:show', val)"
    @confirm="submitBalancer"
  >
    <template #title>
      <div>
        <h3 class="text-base font-semibold text-fg">
          {{ editingBalancer ? `编辑负载均衡器 · ${editingBalancer.tag}` : '新建负载均衡器' }}
        </h3>
        <p class="text-xs text-fg-muted mt-0.5">
          按 Tag 前缀匹配多个出站节点形成高可用/智能选路出口池
        </p>
      </div>
    </template>

    <template #body>
      <div class="space-y-3.5 text-xs">
        <div class="grid grid-cols-1 sm:grid-cols-[120px_1fr] items-center gap-x-4 gap-y-1.5">
          <span class="text-fg-muted sm:text-right">启用状态</span>
          <Switch v-model="form.enabled" label="启用此负载均衡器" />
        </div>

        <label class="grid grid-cols-1 sm:grid-cols-[120px_1fr] items-center gap-x-4 gap-y-1.5">
          <span class="text-fg-muted sm:text-right">Balancer Tag</span>
          <input
            v-model="form.tag"
            type="text"
            placeholder="如 hk-pool / ai-balance"
            class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs font-mono text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
          />
        </label>

        <label class="grid grid-cols-1 sm:grid-cols-[120px_1fr] items-center gap-x-4 gap-y-1.5">
          <span class="text-fg-muted sm:text-right">备注</span>
          <input
            v-model="form.remark"
            type="text"
            placeholder="可选描述"
            class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
          />
        </label>

        <label class="grid grid-cols-1 sm:grid-cols-[120px_1fr] items-center gap-x-4 gap-y-1.5">
          <span class="text-fg-muted sm:text-right">调度策略</span>
          <Select v-model="form.strategy" :options="BALANCER_STRATEGY_OPTIONS" size="sm" />
        </label>

        <div class="grid grid-cols-1 sm:grid-cols-[120px_1fr] items-start gap-x-4 gap-y-1.5">
          <span class="text-fg-muted sm:text-right pt-1.5">Selector 前缀</span>
          <div class="space-y-1.5">
            <input
              v-model="form.selectorText"
              type="text"
              placeholder="逗号分隔 Tag 前缀，如 hk-, sg-1"
              class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs font-mono text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
            />
            <div v-if="globalOutbounds.length > 0" class="flex flex-wrap items-center gap-1">
              <span class="text-[11px] text-fg-muted">已有出站快捷填入:</span>
              <button
                v-for="ob in globalOutbounds"
                :key="ob.id"
                type="button"
                class="px-1.5 py-0.5 rounded border border-line bg-inset text-[11px] font-mono text-fg-muted hover:text-fg hover:border-line-strong"
                @click="appendSelectorTag(ob.tag)"
              >
                + {{ ob.tag }}
              </button>
            </div>
          </div>
        </div>

        <label class="grid grid-cols-1 sm:grid-cols-[120px_1fr] items-center gap-x-4 gap-y-1.5">
          <span class="text-fg-muted sm:text-right">不可用时回退</span>
          <Select v-model="form.fallbackTag" :options="fallbackOptions" size="sm" />
        </label>

        <div class="border-t border-line pt-3 space-y-2.5">
          <div class="rounded-md border border-line bg-inset/40 p-3 flex items-center justify-between gap-3">
            <div>
              <div class="font-medium text-fg">应用到全网全部主机</div>
              <div class="text-[11px] text-fg-muted mt-0.5">仅在该主机存在匹配的出站节点时下发生效</div>
            </div>
            <Switch v-model="form.applyAllWorkers" aria-label="应用到全网主机" />
          </div>

          <div v-if="!form.applyAllWorkers" class="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-40 overflow-y-auto">
            <label
              v-for="wk in workers"
              :key="wk.id"
              class="flex items-center justify-between gap-2 rounded-md border px-3 py-2 cursor-pointer transition-colors"
              :class="
                form.workerIds.includes(wk.id)
                  ? 'border-line-strong bg-active/60'
                  : 'border-line bg-inset/40 hover:border-line-strong'
              "
            >
              <div class="flex items-center gap-2 min-w-0">
                <input
                  type="checkbox"
                  :checked="form.workerIds.includes(wk.id)"
                  class="h-3.5 w-3.5 rounded border-line bg-inset accent-emerald-500 shrink-0 cursor-pointer"
                  @change="toggleWorker(wk.id)"
                />
                <span class="font-medium text-fg truncate">{{ wk.name }}</span>
              </div>
              <span class="font-mono text-[11px] text-fg-muted shrink-0">
                {{ formatPublicHost(wk.publicHost, Boolean(hideIp)) }}
              </span>
            </label>
          </div>
        </div>
      </div>
    </template>
  </Modal>
</template>
