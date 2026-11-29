<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { ChevronDown, Gauge, Globe, Loader2, Plus, Search, X, Zap } from '@lucide/vue';
import MoreActionsMenu from '@/components/shared/MoreActionsMenu.vue';
import TagFilterBar from '@/components/shared/TagFilterBar.vue';
import { useHorizontalScrollFade } from '@/composables/useHorizontalScrollFade.js';
import { useI18n } from '@/i18n/index.js';
import type { NodeAttributeFilters, NodeAttributeOptions } from '@/composables/manual-nodes/filters.js';
import type { PingMode } from '@/composables/useManualNodes.js';

export interface AgentProbeResultSummary {
  id?: string;
  name?: string;
  url: string;
  ok: boolean;
  latencyMs: number;
  country?: string;
  exitIp?: string;
  speedMbps?: number;
}

const { t } = useI18n();

const props = withDefaults(
  defineProps<{
    manualNodesCount?: number;
    filteredNodesCount?: number;
    searchTerm?: string;
    activeTagFilters?: string[];
    manualNodeTags?: string[];
    isSorting?: boolean;
    isSelectionMode?: boolean;
    isPingingAll?: boolean;
    isInspectingNodes?: boolean;
    pingMode?: PingMode | string;
    attrFilters?: NodeAttributeFilters;
    attributeOptions?: NodeAttributeOptions;
    agentProbeMode?: 'latency' | 'geo' | 'speed';
    writeBackProbeNotes?: boolean;
    isAgentProbing?: boolean;
    agentProbeCore?: string;
    agentProbeResults?: AgentProbeResultSummary[];
  }>(),
  {
    manualNodesCount: 0,
    filteredNodesCount: 0,
    searchTerm: '',
    activeTagFilters: () => [],
    manualNodeTags: () => [],
    isSorting: false,
    isSelectionMode: false,
    isPingingAll: false,
    isInspectingNodes: false,
    pingMode: 'local',
    attrFilters: () => ({ protocol: '', country: '', network: '' }),
    attributeOptions: () => ({ protocols: [], countries: [], networks: [] }),
    agentProbeMode: 'geo',
    writeBackProbeNotes: true,
    isAgentProbing: false,
    agentProbeCore: '',
    agentProbeResults: () => [],
  },
);

const emit = defineEmits<{
  'update:searchTerm': [value: string];
  'set-tag-filters': [filters: string[]];
  'toggle-protocol-filter': [protocol: string];
  'toggle-country-filter': [country: string];
  'toggle-network-filter': [network: string];
  'clear-attr-filters': [];
  add: [];
  import: [];
  export: [];
  'batch-rename': [];
  'auto-sort': [];
  deduplicate: [];
  'toggle-sort': [];
  'delete-all': [];
  'toggle-selection-mode': [];
  'ping-all': [];
  'inspect-all': [];
  'update:pingMode': [mode: PingMode];
  'sort-by-latency': [];
  'manage-tags': [];
  'update:agentProbeMode': [mode: 'latency' | 'geo' | 'speed'];
  'update:writeBackProbeNotes': [val: boolean];
  'run-agent-probe': [];
  'clear-agent-probe-results': [];
}>();

const probeMenuOpen = ref(false);
const probeDropdownRef = ref<HTMLElement | null>(null);

const handleProbeOutsideClick = (event: MouseEvent) => {
  if (!probeMenuOpen.value) return;
  if (probeDropdownRef.value && !probeDropdownRef.value.contains(event.target as Node)) {
    probeMenuOpen.value = false;
  }
};

onMounted(() => {
  document.addEventListener('click', handleProbeOutsideClick);
});

onUnmounted(() => {
  document.removeEventListener('click', handleProbeOutsideClick);
});

const hasAttrOptions = computed(() => {
  const opts = props.attributeOptions;
  return Boolean(
    opts &&
    ((opts.protocols && opts.protocols.length > 0) ||
      (opts.networks && opts.networks.length > 0) ||
      (opts.countries && opts.countries.length > 0)),
  );
});

const hasActiveAttrFilters = computed(() =>
  Boolean(props.attrFilters?.protocol || props.attrFilters?.country || props.attrFilters?.network),
);

const networkLabel = (net: string): string => {
  if (net === 'direct') return t('manualNodes.badgeDirect');
  if (net === 'cdn') return t('manualNodes.badgeCdn');
  if (net === 'relay') return t('manualNodes.badgeRelay');
  return net;
};

const handleAttrWheel = (e: WheelEvent): void => {
  const el = e.currentTarget as HTMLElement | null;
  if (el && el.scrollWidth > el.clientWidth && e.deltaY !== 0) {
    e.preventDefault();
    el.scrollLeft += e.deltaY;
  }
};

const searchModel = computed({
  get: () => props.searchTerm,
  set: (val: string) => emit('update:searchTerm', val),
});

const {
  scrollRef: attrScrollRef,
  scrollFadeClass: attrScrollFadeClass,
  updateScrollFade: updateAttrScrollFade,
} = useHorizontalScrollFade({
  deps: () => [
    props.attributeOptions?.protocols?.length,
    props.attributeOptions?.networks?.length,
    props.attributeOptions?.countries?.length,
    hasActiveAttrFilters.value,
  ],
});
</script>

<template>
  <div class="mb-4 min-w-0 rounded-md border border-line bg-surface p-4 shadow-none">
    <div class="flex min-w-0 flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 flex-wrap items-center gap-3">
          <h2 class="text-lg font-semibold text-fg">
            {{ t('manualNodes.title') }}
          </h2>
          <span
            class="rounded-md border border-line bg-transparent px-2 py-0.5 text-xs font-mono font-medium text-fg-muted"
            >{{ manualNodesCount }}</span
          >
        </div>
        <p :title="t('manualNodes.subtitle')" class="mt-1 truncate text-xs text-fg-muted">
          {{ t('manualNodes.subtitle') }}
        </p>
      </div>
      <div
        class="flex w-full min-w-0 flex-wrap items-center justify-end gap-2 sm:w-auto sm:flex-nowrap lg:shrink-0"
        data-testid="manual-node-toolbar-actions"
      >
        <button
          :disabled="isInspectingNodes || manualNodesCount === 0"
          class="inline-flex h-8 w-8 sm:w-auto sm:px-3 items-center justify-center gap-1.5 whitespace-nowrap shrink-0 rounded-md border border-line bg-transparent text-xs font-medium text-fg-muted transition-colors hover:border-line-strong hover:bg-hover hover:text-fg disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent shadow-none"
          data-testid="inspect-all-nodes-btn"
          type="button"
          @click="emit('inspect-all')"
        >
          <Loader2 v-if="isInspectingNodes" aria-hidden="true" class="h-3.5 w-3.5 shrink-0 animate-spin text-sky-500" />
          <Globe v-else aria-hidden="true" class="h-3.5 w-3.5 shrink-0 text-sky-500" stroke-width="1.75" />
          <span class="hidden sm:inline">{{ t('actions.inspectAll') }}</span>
        </button>
        <div ref="probeDropdownRef" class="relative inline-flex items-center shrink-0">
          <button
            :disabled="isPingingAll"
            :title="
              t('manualNodes.pingModeTooltip', {
                mode: pingMode === 'tcping' ? t('manualNodes.pingModeTcping') : t('manualNodes.pingModeLocal'),
              })
            "
            class="inline-flex h-8 px-3 items-center justify-center gap-1.5 whitespace-nowrap shrink-0 rounded-l-md border border-line bg-transparent text-xs font-medium text-fg-muted transition-colors hover:border-line-strong hover:bg-hover hover:text-fg disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent shadow-none"
            type="button"
            @click="emit('ping-all')"
          >
            <Loader2 v-if="isPingingAll || isAgentProbing" aria-hidden="true" class="h-3.5 w-3.5 shrink-0 animate-spin text-emerald-500" />
            <Zap v-else aria-hidden="true" class="h-3.5 w-3.5 shrink-0 text-emerald-500" stroke-width="1.75" />
            {{ isAgentProbing ? '测速中...' : t('actions.pingAll') }}
          </button>
          <button
            type="button"
            :disabled="manualNodesCount === 0"
            title="Master Agent 真连接测速选项"
            aria-label="Master Agent 真连接测速"
            class="inline-flex h-8 w-7 items-center justify-center rounded-r-md border border-l-0 border-line bg-transparent text-fg-muted transition-colors hover:border-line-strong hover:bg-hover hover:text-fg disabled:opacity-50"
            @click.stop="probeMenuOpen = !probeMenuOpen"
          >
            <ChevronDown class="h-3.5 w-3.5" />
          </button>

          <div
            v-if="probeMenuOpen"
            class="absolute right-0 top-full z-40 mt-1.5 w-64 rounded-md border border-line bg-surface p-3 shadow-lg space-y-2.5 text-xs"
            @click.stop
          >
            <div class="flex items-center justify-between gap-2 pb-1.5 border-b border-line">
              <span class="font-semibold text-fg flex items-center gap-1.5">
                <Gauge class="h-3.5 w-3.5 text-emerald-500" />
                Master 真连接测速
              </span>
              <span v-if="agentProbeCore" class="px-1.5 py-0.5 rounded border border-line font-mono text-[10px] text-fg-muted">
                {{ agentProbeCore }}
              </span>
            </div>

            <div class="space-y-1">
              <div class="text-[11px] text-fg-muted">测速模式</div>
              <button
                v-for="opt in [
                  { value: 'latency', label: '仅真实延迟 (URLTest)' },
                  { value: 'geo', label: '延迟 + 落地国家 / IP' },
                  { value: 'speed', label: '延迟 + 落地 + 下载测速' },
                ]"
                :key="opt.value"
                type="button"
                class="w-full text-left px-2.5 py-1.5 rounded text-xs transition-colors flex items-center justify-between"
                :class="
                  agentProbeMode === opt.value
                    ? 'bg-active text-fg font-semibold'
                    : 'text-fg-muted hover:bg-hover hover:text-fg'
                "
                @click="emit('update:agentProbeMode', opt.value as 'latency' | 'geo' | 'speed')"
              >
                <span>{{ opt.label }}</span>
                <span v-if="agentProbeMode === opt.value" class="text-[10px] font-mono">✓</span>
              </button>
            </div>

            <label class="flex items-center justify-between gap-2 pt-1 cursor-pointer select-none">
              <span class="text-xs text-fg-muted">测速结果写回节点备注</span>
              <input
                type="checkbox"
                :checked="writeBackProbeNotes"
                class="h-3.5 w-3.5 accent-neutral-700 dark:accent-neutral-300"
                @change="emit('update:writeBackProbeNotes', ($event.target as HTMLInputElement).checked)"
              />
            </label>

            <button
              type="button"
              :disabled="isAgentProbing || manualNodesCount === 0"
              class="w-full h-8 px-3 rounded-md border border-line-strong bg-active text-xs font-semibold text-fg hover:bg-hover disabled:opacity-50 transition-colors"
              @click="
                probeMenuOpen = false;
                emit('run-agent-probe');
              "
            >
              {{ isAgentProbing ? '真连接测速中...' : '开始真连接测速' }}
            </button>
          </div>
        </div>
        <button
          class="inline-flex h-8 px-3 items-center justify-center gap-1.5 whitespace-nowrap shrink-0 rounded-md border border-line-strong bg-active text-xs font-semibold text-fg transition-colors hover:bg-hover shadow-none"
          @click="emit('add')"
        >
          <Plus class="h-3.5 w-3.5 shrink-0" stroke-width="2" />
          {{ t('actions.add') }}
        </button>
        <MoreActionsMenu menu-width-class="w-48">
          <template #menu="{ close }">
            <button
              :class="isSelectionMode ? 'text-fg font-semibold' : ''"
              class="w-full text-left px-3 py-2 rounded text-xs text-fg-muted hover:bg-hover hover:text-fg font-medium transition-colors"
              @click="
                emit('toggle-selection-mode');
                close();
              "
            >
              {{ isSelectionMode ? t('actions.exitBatch') : t('actions.bulkActions') }}
            </button>
            <button
              class="w-full text-left px-3 py-2 rounded text-xs text-fg-muted hover:bg-hover hover:text-fg transition-colors"
              @click="
                emit('import');
                close();
              "
            >
              {{ t('actions.importSubscription') }}
            </button>
            <button
              :disabled="manualNodesCount === 0"
              class="w-full text-left px-3 py-2 rounded text-xs text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              data-testid="export-manual-nodes-btn"
              @click="
                emit('export');
                close();
              "
            >
              {{ t('actions.exportNodes') }}
            </button>
            <div class="my-1 border-t border-line"></div>
            <button
              :disabled="manualNodesCount === 0"
              class="w-full text-left px-3 py-2 rounded text-xs text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              data-testid="batch-rename-manual-nodes-btn"
              @click="
                emit('batch-rename');
                close();
              "
            >
              {{ t('actions.batchRename') }}
            </button>
            <button
              v-if="manualNodeTags.length > 0"
              class="w-full text-left px-3 py-2 rounded text-xs text-fg-muted hover:bg-hover hover:text-fg transition-colors"
              data-testid="manage-manual-node-tags"
              @click="
                emit('manage-tags');
                close();
              "
            >
              {{ t('actions.manageTags') }}
            </button>
            <button
              class="w-full text-left px-3 py-2 rounded text-xs text-fg-muted hover:bg-hover hover:text-fg transition-colors"
              @click="
                emit('deduplicate');
                close();
              "
            >
              {{ t('actions.deduplicate') }}
            </button>
            <div class="my-1 border-t border-line"></div>
            <button
              class="w-full text-left px-3 py-2 rounded text-xs text-fg-muted hover:bg-hover hover:text-fg transition-colors"
              @click="
                emit('auto-sort');
                close();
              "
            >
              {{ t('actions.autoSort') }}
            </button>
            <button
              class="w-full text-left px-3 py-2 rounded text-xs text-fg-muted hover:bg-hover hover:text-fg transition-colors"
              @click="
                emit('sort-by-latency');
                close();
              "
            >
              {{ t('actions.sortByLatency') }}
            </button>
            <button
              class="w-full text-left px-3 py-2 rounded text-xs transition-colors text-fg-muted hover:bg-hover hover:text-fg"
              @click="
                emit('toggle-sort');
                close();
              "
            >
              {{ isSorting ? t('actions.finishSort') : t('actions.manualSort') }}
            </button>
            <div class="my-1 border-t border-line"></div>
            <div class="px-2 py-1.5" data-testid="ping-mode-selector">
              <div class="mb-1.5 px-1 text-[11px] font-medium text-fg-muted/80">
                {{ t('manualNodes.pingModeLabel') }}
              </div>
              <div
                :aria-label="t('manualNodes.pingModeLabel')"
                class="grid grid-cols-2 rounded-md border border-line overflow-hidden divide-x divide-line"
                role="group"
              >
                <button
                  :aria-pressed="pingMode !== 'tcping'"
                  :class="
                    pingMode !== 'tcping'
                      ? 'bg-active text-fg font-semibold'
                      : 'bg-transparent text-fg-muted hover:bg-hover hover:text-fg'
                  "
                  class="rounded-none px-2 py-1 text-[11px] whitespace-nowrap transition-colors"
                  data-testid="ping-mode-local-btn"
                  type="button"
                  @click="emit('update:pingMode', 'local')"
                >
                  {{ t('manualNodes.pingModeLocal') }}
                </button>
                <button
                  :aria-pressed="pingMode === 'tcping'"
                  :class="
                    pingMode === 'tcping'
                      ? 'bg-active text-fg font-semibold'
                      : 'bg-transparent text-fg-muted hover:bg-hover hover:text-fg'
                  "
                  class="rounded-none px-2 py-1 text-[11px] whitespace-nowrap transition-colors"
                  data-testid="ping-mode-tcping-btn"
                  type="button"
                  @click="emit('update:pingMode', 'tcping')"
                >
                  {{ t('manualNodes.pingModeTcping') }}
                </button>
              </div>
            </div>
            <div class="my-1 border-t border-line"></div>
            <button
              class="w-full text-left px-3 py-2 rounded text-xs text-red-400 hover:bg-red-500/15 hover:text-red-400 transition-colors"
              @click="
                emit('delete-all');
                close();
              "
            >
              {{ t('actions.clearAll') }}
            </button>
          </template>
        </MoreActionsMenu>
      </div>
    </div>

    <div class="relative mt-4" data-testid="manual-node-search">
      <Search
        aria-hidden="true"
        class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-subtle"
      />
      <input
        v-model="searchModel"
        :aria-label="t('manualNodes.searchLabel')"
        :disabled="isSorting"
        :placeholder="t('manualNodes.searchPlaceholder')"
        class="w-full rounded-md border border-line bg-transparent py-2 pl-9 pr-24 text-xs text-fg outline-none transition focus:border-line-strong disabled:cursor-not-allowed disabled:opacity-50 placeholder:text-fg-subtle"
        type="text"
      />
      <div v-if="searchTerm" class="absolute right-2.5 top-1/2 flex -translate-y-1/2 items-center gap-1.5">
        <span class="pointer-events-none text-xs font-mono text-fg-muted">
          {{ filteredNodesCount }}/{{ manualNodesCount }}
        </span>
        <button
          :aria-label="t('actions.clearSearch')"
          class="rounded p-0.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg cursor-pointer"
          type="button"
          @click="searchModel = ''"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>

    <div
      v-if="manualNodeTags.length > 0 || activeTagFilters.length > 0"
      class="mt-3 flex w-full min-w-0 items-center gap-1.5 md:hidden"
      data-testid="manual-node-mobile-tags"
    >
      <TagFilterBar
        :active-filters="activeTagFilters"
        :tags="manualNodeTags"
        test-id-prefix="manual-node-mobile-tag"
        @update:active-filters="emit('set-tag-filters', $event)"
      />
    </div>

    <div
      v-if="manualNodeTags.length > 0 || activeTagFilters.length > 0"
      class="hidden md:flex w-full min-w-0 items-center gap-1.5 mt-3"
    >
      <TagFilterBar
        :active-filters="activeTagFilters"
        :tags="manualNodeTags"
        test-id-prefix="manual-node-tag"
        @update:active-filters="emit('set-tag-filters', $event)"
      />
    </div>

    <div
      v-if="hasAttrOptions || hasActiveAttrFilters"
      ref="attrScrollRef"
      :class="attrScrollFadeClass"
      class="mt-2.5 flex w-full min-w-0 items-center gap-1.5 overflow-x-auto no-scrollbar"
      data-testid="manual-node-attr-filters"
      @scroll.passive="updateAttrScrollFade"
      @wheel="handleAttrWheel"
    >
      <button
        v-for="item in attributeOptions.protocols"
        :key="`proto-${item.value}`"
        :class="
          attrFilters?.protocol === item.value
            ? 'bg-active text-fg border-line-strong font-semibold'
            : 'bg-transparent text-fg-muted border-line hover:text-fg hover:bg-hover'
        "
        class="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs leading-4 font-medium rounded-md transition-colors border shrink-0 whitespace-nowrap cursor-pointer"
        data-testid="attr-filter-protocol"
        type="button"
        @click="emit('toggle-protocol-filter', item.value)"
      >
        <span class="font-mono">{{ item.label }}</span>
        <span class="font-mono text-xs leading-none text-fg-subtle">{{ item.count }}</span>
      </button>

      <span
        v-if="
          attributeOptions.protocols?.length > 0 &&
          (attributeOptions.networks?.length > 0 || attributeOptions.countries?.length > 0)
        "
        aria-hidden="true"
        class="mx-0.5 h-4 w-px shrink-0 bg-line"
      ></span>

      <button
        v-for="item in attributeOptions.networks"
        :key="`net-${item.value}`"
        :class="
          attrFilters?.network === item.value
            ? 'bg-active text-fg border-line-strong font-semibold'
            : 'bg-transparent text-fg-muted border-line hover:text-fg hover:bg-hover'
        "
        class="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs leading-4 font-medium rounded-md transition-colors border shrink-0 whitespace-nowrap cursor-pointer"
        data-testid="attr-filter-network"
        type="button"
        @click="emit('toggle-network-filter', item.value)"
      >
        <span
          :class="{
            'bg-emerald-500': item.value === 'direct',
            'bg-sky-400': item.value === 'cdn',
            'bg-amber-500': item.value === 'relay',
          }"
          class="h-1.5 w-1.5 rounded-full shrink-0"
        ></span>
        <span>{{ networkLabel(item.value) }}</span>
        <span class="font-mono text-xs leading-none text-fg-subtle">{{ item.count }}</span>
      </button>

      <span
        v-if="attributeOptions.networks?.length > 0 && attributeOptions.countries?.length > 0"
        aria-hidden="true"
        class="mx-0.5 h-4 w-px shrink-0 bg-line"
      ></span>

      <button
        v-for="item in attributeOptions.countries"
        :key="`country-${item.value}`"
        :class="
          attrFilters?.country === item.value
            ? 'bg-active text-fg border-line-strong font-semibold'
            : 'bg-transparent text-fg-muted border-line hover:text-fg hover:bg-hover'
        "
        class="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs leading-4 font-medium rounded-md transition-colors border shrink-0 whitespace-nowrap cursor-pointer"
        data-testid="attr-filter-country"
        type="button"
        @click="emit('toggle-country-filter', item.value)"
      >
        <span>{{ item.label }}</span>
        <span class="font-mono text-xs leading-none text-fg-subtle">{{ item.count }}</span>
      </button>

      <button
        v-if="hasActiveAttrFilters"
        class="inline-flex items-center gap-1 px-2.5 py-1 text-xs leading-4 font-medium rounded-md border border-transparent text-fg-subtle transition-colors hover:bg-hover hover:text-fg shrink-0 whitespace-nowrap cursor-pointer"
        data-testid="clear-attr-filters-btn"
        type="button"
        @click="emit('clear-attr-filters')"
      >
        <X class="h-3.5 w-3.5" />
        {{ t('manualNodes.clearAttrFilters') }}
      </button>
    </div>

    <div v-if="agentProbeResults.length > 0" class="mt-3 pt-3 border-t border-line space-y-2 text-xs">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <span class="font-semibold text-fg">真连接测速结果</span>
          <span
            v-if="agentProbeCore"
            class="px-1.5 py-0.5 rounded border border-line font-mono text-[11px] text-fg-muted"
          >
            {{ agentProbeCore }}
          </span>
        </div>
        <button
          type="button"
          class="inline-flex h-7 px-2 items-center gap-1 rounded-md border border-line text-fg-muted hover:text-fg hover:bg-hover hover:border-line-strong transition-colors"
          @click="emit('clear-agent-probe-results')"
        >
          <X class="h-3 w-3" />
          收起结果
        </button>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
        <div
          v-for="(item, idx) in agentProbeResults"
          :key="item.id || idx"
          class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md border border-line bg-elevated-card"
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
  </div>
</template>
