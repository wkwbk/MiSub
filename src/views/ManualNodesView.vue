<script setup lang="ts">
import { defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue';
import type { Ref } from 'vue';
import type { ManualNodeItem } from '@misub/core/types.js';
import type { StoreMisubItem } from '@/queries/useAppDataQueries.js';
import { request } from '@/lib/http.js';
import { useDataStore } from '@/stores/useDataStore.js';
import { useManualNodes, type TagBatchMode } from '@/composables/useManualNodes.js';
import type { DedupPlan } from '@/composables/manual-nodes/dedup.js';
import { useSortingMode } from '@/composables/useSortingMode.js';
import { useNodeForms } from '@/composables/useNodeForms.js';
import { useToastStore } from '@/stores/useToastStore.js';
import ManualNodePanel from '@/components/nodes/ManualNodePanel.vue';
import Modal from '@/components/ui/Modal.vue';
import ManualNodeEditModal from '@/components/modals/ManualNodeEditModal.vue';
import ManualNodeDedupModal from '@/components/modals/ManualNodeDedupModal.vue';
import ImportModal from '@/components/modals/ImportModal.vue';
import BatchTagModal from '@/components/modals/BatchTagModal.vue';
import Select from '@/components/ui/Select.vue';
import Switch from '@/components/ui/Switch.vue';
import { useI18n } from '@/i18n/index.js';
import { scheduleIdlePrefetch } from '@/utils/prefetch.js';

const loadTagManagementModal = () => import('@/components/modals/TagManagementModal.vue');
const TagManagementModal = defineAsyncComponent(loadTagManagementModal);

let cancelModalPrefetch = () => {};
onMounted(() => {
  cancelModalPrefetch = scheduleIdlePrefetch([loadTagManagementModal]);
});
onUnmounted(() => {
  cancelModalPrefetch();
});

const dataStore = useDataStore();
const { showToast } = useToastStore();
const { t } = useI18n();

const isSortingNodes = useSortingMode();
const showDeleteNodesModal = ref(false);
const showBatchDeleteModal = ref(false);
const batchDeleteIds = ref<string[]>([]);
const showSubscriptionImportModal = ref(false);
const showDedupModal = ref(false);
const dedupPlan = ref<DedupPlan | null>(null);
const showBatchTagModal = ref(false);
const batchTagIds = ref<string[]>([]);
const showTagManagementModal = ref(false);

const {
  manualNodes: rawManualNodes,
  manualNodesCurrentPage,
  manualNodesTotalPages,
  paginatedManualNodes,
  searchTerm,
  changeManualNodesPage,
  addNode,
  updateNode,
  deleteNode,
  deleteAllNodes,
  addNodesFromBulk,
  autoSortNodes,
  buildDedupPlan,
  applyDedupPlan,
  reorderManualNodes,
  manualNodeTags,
  renameTag,
  deleteTag,
  reorderTags,
  activeTagFilters,
  setTagFilters,
  toggleTagFilter,
  attrFilters,
  toggleProtocolFilter,
  toggleCountryFilter,
  toggleNetworkFilter,
  clearAttrFilters,
  batchUpdateTags,
  batchDeleteNodes,
  batchRenameNodes,
  manualNodesPerPage,
  nodeInspectMap,
  isInspectingNodes,
  pingMode,
  setPingMode,
  inspectNodes,
  pingResults,
  pingingNodes,
  isPingingAll,
  pingNodeId,
  pingAllNodes,
  sortNodesByLatency,
} = useManualNodes();
const manualNodes = rawManualNodes as unknown as Ref<ManualNodeItem[]>;

watch(
  () => manualNodes.value.map((n) => `${n.id}:${n.url}`).join('|'),
  () => {
    if (manualNodes.value.length > 0) {
      inspectNodes(manualNodes.value, { silent: true });
    }
  },
  { immediate: true },
);

const handleSearchTermUpdate = (val: string) => {
  searchTerm.value = val;
};

const {
  showModal: showNodeModal,
  isNew: isNewNode,
  editingNode,
  conflictState: nodeConflict,
  openAdd: handleAddNode,
  openEdit: handleEditNode,
  handleUrlInput: handleNodeUrlInput,
  isSaving: isSavingNode,
  handleSave: handleSaveNode,
  reloadFromConflict: reloadNodeConflict,
  forceSaveFromConflict: forceSaveNodeConflict,
} = useNodeForms({ addNode, updateNode });

const handleDeleteNodeWithCleanup = (nodeId: string) => {
  deleteNode(nodeId);
};

const handleDeleteAllNodesWithCleanup = () => {
  deleteAllNodes();
  showDeleteNodesModal.value = false;
};

const handleAutoSortNodes = async () => {
  const res = await autoSortNodes();
  if (res.ok) {
    showToast(t('manualNodes.sortedByRegion'), 'success');
  }
};

const handleSortByLatency = async () => {
  const ok = await sortNodesByLatency();
  showToast(ok ? t('manualNodes.sortByLatencyDone') : t('manualNodes.sortByLatencyNoData'), ok ? 'success' : 'warning');
};

const handleDeduplicateNodes = () => {
  const plan = buildDedupPlan();
  if (!plan || plan.removeCount === 0) {
    showToast(t('manualNodes.noDuplicates'), 'info');
    return;
  }
  dedupPlan.value = plan;
  showDedupModal.value = true;
};

const handleOpenBatchTagModal = (ids: string[]) => {
  batchTagIds.value = ids;
  showBatchTagModal.value = true;
};

const handleBatchTagConfirm = (payload: { tags: string[]; mode: TagBatchMode }) => {
  batchUpdateTags(batchTagIds.value, payload);
  batchTagIds.value = [];
};

const handleBatchDeleteRequest = (ids: string[]) => {
  if (ids && ids.length > 0) {
    batchDeleteIds.value = ids;
    showBatchDeleteModal.value = true;
  }
};

const confirmBatchDelete = () => {
  batchDeleteNodes(batchDeleteIds.value);
  batchDeleteIds.value = [];
  showBatchDeleteModal.value = false;
};

const handleOpenTagManagement = () => {
  showTagManagementModal.value = true;
};

const handleTagRename = async (oldName: string, newName: string) => {
  const ok = await renameTag(oldName, newName);
  if (ok) {
    showToast(t('tags.tagRenamed', { oldName, newName }), 'success');
  }
};

const handleTagDelete = async (tagName: string) => {
  const ok = await deleteTag(tagName);
  if (ok) {
    showToast(t('tags.tagDeleted', { name: tagName }), 'success');
  }
};

const handleTagReorder = (newOrder: string[]) => {
  reorderTags(newOrder);
};

// --- Master Agent 真连接测速联动 ---
interface AgentProbeResultItem {
  id?: string;
  name?: string;
  url: string;
  ok: boolean;
  latencyMs: number;
  probeMode?: 'core' | 'tcp-fallback';
  coreEngine?: string;
  exitIp?: string;
  country?: string;
  speedMbps?: number;
  error?: string;
}

const AGENT_PROBE_MODE_OPTIONS = [
  { value: 'latency', label: '仅真实延迟' },
  { value: 'geo', label: '延迟 + 落地国家/IP' },
  { value: 'speed', label: '延迟 + 落地 + 下载测速' },
];

const agentProbeMode = ref<'latency' | 'geo' | 'speed'>('geo');
const writeBackProbeNotes = ref(true);
const isAgentProbing = ref(false);
const agentProbeResults = ref<AgentProbeResultItem[]>([]);
const agentProbeCore = ref('');

async function runAgentProbeForManualNodes() {
  const candidates = manualNodes.value.filter((n) => n.enabled && n.url);
  if (candidates.length === 0) {
    showToast('当前没有可测速的启用节点', 'info');
    return;
  }
  const batch = candidates.slice(0, 50);
  isAgentProbing.value = true;
  try {
    const res = await request<{
      success: boolean;
      probeCore?: string;
      results?: AgentProbeResultItem[];
      error?: string;
    }>('/api/agent/probe', {
      method: 'POST',
      body: JSON.stringify({
        targets: batch.map((n) => ({ id: n.id, name: n.name || '', url: n.url })),
        mode: agentProbeMode.value,
        timeoutMs: agentProbeMode.value === 'speed' ? 10000 : 5000,
      }),
    });

    if (!res.success || !Array.isArray(res.results)) {
      showToast(res.error || 'Master Agent 测速失败', 'error');
      return;
    }

    agentProbeResults.value = res.results;
    agentProbeCore.value = res.probeCore || '';
    const okList = res.results.filter((r) => r.ok);

    if (writeBackProbeNotes.value && okList.length > 0) {
      let updatedCount = 0;
      for (const r of okList) {
        const node = rawManualNodes.value.find((n) => n.id === r.id);
        if (!node) continue;
        const parts = [`${r.latencyMs}ms`];
        if (r.country) parts.push(r.country);
        if (r.exitIp) parts.push(r.exitIp);
        if (r.speedMbps) parts.push(`${r.speedMbps}Mbps`);
        const probeSummary = `[Agent测速: ${parts.join(' · ')}]`;
        const cleanedNotes = String(node.notes || '')
          .replace(/\[Agent测速:[^\]]*\]/g, '')
          .trim();
        const nextNotes = cleanedNotes ? `${cleanedNotes} ${probeSummary}` : probeSummary;
        const saveRes = await updateNode({ ...(node as StoreMisubItem), notes: nextNotes }, { force: true });
        if (saveRes?.ok) updatedCount++;
      }
      showToast(
        `真连接测速完成：${okList.length}/${res.results.length} 可用（已写回 ${updatedCount} 个节点备注）`,
        'success',
      );
    } else {
      showToast(`真连接测速完成：${okList.length}/${res.results.length} 可用`, 'success');
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'error');
  } finally {
    isAgentProbing.value = false;
  }
}
</script>

<template>
  <div class="w-full">
    <!-- Master Agent Real Probe Bar -->
    <div
      v-if="manualNodes.length > 0"
      class="mb-4 min-w-0 rounded-md border border-line bg-surface px-4 py-3 shadow-none space-y-2.5 text-xs"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <span class="font-semibold text-fg">Master Agent 真连接测速</span>
          <span v-if="agentProbeCore" class="px-2 py-0.5 rounded-md border border-line bg-transparent font-mono text-[11px] text-fg-muted">
            {{ agentProbeCore }}
          </span>
        </div>
        <div class="flex flex-wrap items-center gap-3">
          <div class="w-44">
            <Select v-model="agentProbeMode" :options="AGENT_PROBE_MODE_OPTIONS" size="sm" aria-label="测速模式" />
          </div>
          <Switch v-model="writeBackProbeNotes" label="写回节点备注" />
          <button
            type="button"
            class="inline-flex h-8 px-3 items-center justify-center gap-1.5 rounded-md border border-line-strong bg-active text-xs font-semibold text-fg transition-colors hover:bg-hover disabled:opacity-50 shadow-none"
            :disabled="isAgentProbing"
            @click="runAgentProbeForManualNodes"
          >
            {{ isAgentProbing ? '测速中...' : '真连接测速' }}
          </button>
          <button
            v-if="agentProbeResults.length > 0"
            type="button"
            class="h-8 px-2.5 rounded-md border border-line bg-transparent text-fg-muted hover:text-fg hover:bg-hover hover:border-line-strong transition-colors"
            @click="agentProbeResults = []"
          >
            收起结果
          </button>
        </div>
      </div>

      <div v-if="agentProbeResults.length > 0" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2 pt-1">
        <div
          v-for="(item, idx) in agentProbeResults"
          :key="item.id || idx"
          class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md border border-line bg-bg"
        >
          <span class="truncate text-fg">{{ item.name || item.url }}</span>
          <span class="shrink-0 flex items-center gap-1.5 font-mono">
            <span v-if="item.country" class="px-1 rounded bg-hover text-fg-muted">{{ item.country }}</span>
            <span v-if="item.speedMbps" class="text-sky-600 dark:text-sky-400">{{ item.speedMbps }}M</span>
            <span :class="item.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'">
              {{ item.ok ? `${item.latencyMs}ms` : 'FAIL' }}
            </span>
          </span>
        </div>
      </div>
    </div>
    <ManualNodePanel
      :active-tag-filters="activeTagFilters"
      :attr-filters="attrFilters"
      :current-page="manualNodesCurrentPage"
      :is-inspecting-nodes="isInspectingNodes"
      :is-pinging-all="isPingingAll"
      :is-sorting="isSortingNodes"
      :items-per-page="manualNodesPerPage"
      :manual-nodes="manualNodes"
      :node-inspect-map="nodeInspectMap"
      :paginated-manual-nodes="paginatedManualNodes"
      :ping-mode="pingMode"
      :ping-results="pingResults"
      :pinging-nodes="pingingNodes"
      :search-term="searchTerm"
      :tags="manualNodeTags"
      :total-pages="manualNodesTotalPages"
      @add="handleAddNode"
      @deduplicate="handleDeduplicateNodes"
      @delete="handleDeleteNodeWithCleanup"
      @edit="(id) => handleEditNode(manualNodes.find((n) => n.id === id))"
      @import="showSubscriptionImportModal = true"
      @inspect-all="inspectNodes(manualNodes, { force: true })"
      @ping="pingNodeId"
      @reorder="reorderManualNodes"
      @update:items-per-page="(val) => (manualNodesPerPage = val)"
      @update:ping-mode="setPingMode"
      @change-page="changeManualNodesPage"
      @update:search-term="handleSearchTermUpdate"
      @toggle-sort="isSortingNodes = !isSortingNodes"
      @auto-sort="handleAutoSortNodes"
      @delete-all="showDeleteNodesModal = true"
      @set-tag-filters="setTagFilters"
      @toggle-tag-filter="toggleTagFilter"
      @toggle-protocol-filter="toggleProtocolFilter"
      @toggle-country-filter="toggleCountryFilter"
      @toggle-network-filter="toggleNetworkFilter"
      @clear-attr-filters="clearAttrFilters"
      @batch-delete-nodes="handleBatchDeleteRequest"
      @batch-rename-nodes="batchRenameNodes"
      @open-batch-tag-modal="handleOpenBatchTagModal"
      @manage-tags="handleOpenTagManagement"
      @ping-all="pingAllNodes"
      @sort-by-latency="handleSortByLatency"
    />

    <ManualNodeEditModal
      v-model:editing-node="editingNode"
      v-model:show="showNodeModal"
      :conflict="nodeConflict"
      :is-new="isNewNode"
      :is-saving="isSavingNode"
      :tags="manualNodeTags"
      @confirm="handleSaveNode"
      @force-save-conflict="forceSaveNodeConflict"
      @input-url="handleNodeUrlInput"
      @reload-conflict="reloadNodeConflict"
    />
    <ManualNodeDedupModal
      v-model:show="showDedupModal"
      :plan="dedupPlan!"
      @confirm="
        applyDedupPlan(dedupPlan!);
        showDedupModal = false;
        dedupPlan = null;
      "
    />

    <BatchTagModal v-model:show="showBatchTagModal" :tags="manualNodeTags" @confirm="handleBatchTagConfirm" />

    <TagManagementModal
      v-model:show="showTagManagementModal"
      :tags="manualNodeTags"
      @delete="handleTagDelete"
      @rename="handleTagRename"
      @reorder="handleTagReorder"
    />

    <Modal v-model:show="showDeleteNodesModal" @confirm="handleDeleteAllNodesWithCleanup">
      <template #title>
        <h3 class="text-lg font-bold text-red-500">
          {{ t('manualNodes.deleteAllConfirmTitle') }}
        </h3>
      </template>
      <template #body>
        <p class="text-sm text-fg-subtle">
          {{ t('manualNodes.deleteAllConfirmBody') }}
        </p>
      </template>
    </Modal>

    <Modal v-model:show="showBatchDeleteModal" @confirm="confirmBatchDelete">
      <template #title>
        <h3 class="text-lg font-bold text-red-500">
          {{ t('manualNodes.batchDeleteConfirmTitle') }}
        </h3>
      </template>
      <template #body>
        <p class="text-sm text-fg-muted">
          {{ t('manualNodes.batchDeleteConfirmBody', { count: batchDeleteIds.length }) }}
        </p>
      </template>
    </Modal>

    <ImportModal
      :add-nodes-from-bulk="addNodesFromBulk"
      :batch-rename-nodes="batchRenameNodes"
      :show="showSubscriptionImportModal"
      :tags="manualNodeTags"
      mode="nodes"
      @update:show="showSubscriptionImportModal = $event"
    />
  </div>
</template>
