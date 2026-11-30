<script setup lang="ts">
import { reactive, ref, watch } from 'vue';
import { request } from '@/lib/http.js';
import Modal from '@/components/ui/Modal.vue';
import { formatPublicHost } from '../constants.js';
import type { WorkerInfo } from '../types.js';

const props = defineProps<{
  show: boolean;
  workers: WorkerInfo[];
  defaultWorkerIds?: string[];
  hideIp?: boolean;
}>();

const emit = defineEmits<{
  'update:show': [value: boolean];
  deployed: [message: string];
  flash: [message: string, isError?: boolean];
}>();

const TEMPLATE_PRESETS = [
  { id: 'reality-vision', label: 'VLESS + REALITY (24443)', desc: 'TCP Raw + Vision，直连抗封锁主力' },
  { id: 'xhttp-reality', label: 'VLESS + XHTTP + REALITY (24444)', desc: 'XHTTP 分片传输 + REALITY' },
  { id: 'hysteria2', label: 'Hysteria2 (8443 UDP)', desc: 'sing-box QUIC，弱网高吞吐（自动自签）' },
  { id: 'tuic', label: 'TUIC v5 (9443 UDP)', desc: 'sing-box BBR + QUIC h3（自动自签）' },
  { id: 'anytls', label: 'AnyTLS (10443 TCP)', desc: 'sing-box 抗 TLS-in-TLS 指纹特征' },
  { id: 'ws-tls-cf', label: 'VLESS + WS + TLS (443)', desc: '适配 Cloudflare CDN 过墙' },
  { id: 'httpupgrade-tls-cf', label: 'VLESS + HTTPUpgrade + TLS (2053)', desc: '轻量级 CDN 升级传输' },
];

const deploying = ref(false);
const form = reactive({
  workerIds: [] as string[],
  presets: ['reality-vision', 'hysteria2'] as string[],
  tlsServerName: '',
  shareHost: '',
});

watch(
  () => props.show,
  (open) => {
    if (!open) return;
    if (props.defaultWorkerIds && props.defaultWorkerIds.length > 0) {
      form.workerIds = [...props.defaultWorkerIds];
    } else if (props.workers.length > 0) {
      form.workerIds = [props.workers[0].id];
    } else {
      form.workerIds = [];
    }
    if (form.presets.length === 0) {
      form.presets = ['reality-vision', 'hysteria2'];
    }
    form.tlsServerName = '';
    form.shareHost = '';
  },
);

function toggleWorker(id: string) {
  if (form.workerIds.includes(id)) {
    form.workerIds = form.workerIds.filter((x) => x !== id);
  } else {
    form.workerIds = [...form.workerIds, id];
  }
}

function togglePreset(id: string) {
  if (form.presets.includes(id)) {
    form.presets = form.presets.filter((x) => x !== id);
  } else {
    form.presets = [...form.presets, id];
  }
}

async function deployTemplates() {
  if (form.workerIds.length === 0) {
    emit('flash', '请选择至少一台目标主机', true);
    return;
  }
  if (form.presets.length === 0) {
    emit('flash', '请选择至少一个入站模板预设', true);
    return;
  }
  deploying.value = true;
  try {
    const res = await request<{
      success: boolean;
      createdInbounds?: Array<{ id: string }>;
      skipped?: string[];
      syncedCount?: number;
      error?: string;
    }>('/api/agent/inbounds/deploy-template', {
      method: 'POST',
      body: JSON.stringify({
        workerIds: form.workerIds,
        presets: form.presets,
        tlsServerName: form.tlsServerName.trim() || undefined,
        shareHost: form.shareHost.trim() || undefined,
      }),
    });
    if (!res.success) {
      emit('flash', res.error || '部署模板失败', true);
      return;
    }
    const count = res.createdInbounds?.length ?? 0;
    const skipNote = res.skipped && res.skipped.length > 0 ? `（跳过 ${res.skipped.length} 项）` : '';
    emit('update:show', false);
    emit(
      'deployed',
      `已批量部署 ${count} 条入站${skipNote}，并同步更新 MiSub 节点（${res.syncedCount ?? 0} 条）`,
    );
  } catch (err) {
    emit('flash', err instanceof Error ? err.message : String(err), true);
  } finally {
    deploying.value = false;
  }
}
</script>

<template>
  <Modal
    :show="show"
    size="xl"
    :confirm-text="deploying ? '部署中...' : '一键部署入站'"
    :confirm-loading="deploying"
    :close-on-confirm="false"
    cancel-text="取消"
    @update:show="(val) => emit('update:show', val)"
    @confirm="deployTemplates"
  >
    <template #title>
      <div>
        <h3 class="text-base font-semibold text-fg">一键套用入站模板组</h3>
        <p class="text-xs text-fg-muted mt-0.5">
          自动生成密钥与避让已占端口，将标准化协议栈批量部署到所选主机（按规则自动授权的用户将自动继承）
        </p>
      </div>
    </template>

    <template #body>
      <div class="space-y-4 text-xs">
        <!-- Target Hosts -->
        <div class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <span class="font-semibold text-fg">1. 选择目标主机 ({{ form.workerIds.length }}/{{ workers.length }})</span>
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="text-[11px] text-fg-muted hover:text-fg hover:underline"
                @click="form.workerIds = workers.map((w) => w.id)"
              >
                全选主机
              </button>
              <button
                type="button"
                class="text-[11px] text-fg-muted hover:text-fg hover:underline"
                @click="form.workerIds = []"
              >
                清空
              </button>
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-40 overflow-y-auto">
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

        <!-- Presets -->
        <div class="space-y-2">
          <span class="font-semibold text-fg block">2. 选择要部署的协议栈 ({{ form.presets.length }})</span>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label
              v-for="p in TEMPLATE_PRESETS"
              :key="p.id"
              class="flex items-start gap-2.5 rounded-md border px-3 py-2.5 cursor-pointer transition-colors"
              :class="
                form.presets.includes(p.id)
                  ? 'border-line-strong bg-active/60'
                  : 'border-line bg-inset/40 hover:border-line-strong'
              "
            >
              <input
                type="checkbox"
                :checked="form.presets.includes(p.id)"
                class="mt-0.5 h-3.5 w-3.5 rounded border-line bg-inset accent-emerald-500 shrink-0 cursor-pointer"
                @change="togglePreset(p.id)"
              />
              <div class="min-w-0">
                <div class="font-medium text-fg">{{ p.label }}</div>
                <div class="text-[11px] text-fg-muted mt-0.5">{{ p.desc }}</div>
              </div>
            </label>
          </div>
        </div>

        <!-- Optional Overrides -->
        <div class="border-t border-line pt-3 grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label class="space-y-1">
            <span class="block text-fg-muted">可选 TLS ServerName (SNI)</span>
            <input
              v-model="form.tlsServerName"
              type="text"
              placeholder="如 bing.com 或 cdn.example.com"
              class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
            />
          </label>
          <label class="space-y-1">
            <span class="block text-fg-muted">可选分享覆盖域名 (ShareHost)</span>
            <input
              v-model="form.shareHost"
              type="text"
              placeholder="如 NAT 域名或优选域名（留空用主机地址）"
              class="w-full h-8 px-3 rounded-md border border-line bg-inset text-xs text-fg placeholder:text-fg-subtle focus:border-line-strong focus:outline-none"
            />
          </label>
        </div>
      </div>
    </template>
  </Modal>
</template>
