<template>
  <div ref="wrapRef" class="group-bar-wrap">
    <div class="group-bar" role="tablist" aria-label="分组">
      <button
        class="group-chip"
        type="button"
        role="tab"
        :aria-selected="!groupId"
        :class="{ on: !groupId }"
        @click="$emit('update:groupId', '')"
      >
        全部 <b>{{ total }}</b>
      </button>
      <button
        v-for="group in visibleChips"
        :key="group.id"
        class="group-chip"
        type="button"
        role="tab"
        :aria-selected="groupId === group.id"
        :class="{ on: groupId === group.id }"
        @click="$emit('update:groupId', group.id)"
      >
        {{ group.name }}
        <b>{{ group.count }}</b>
      </button>
      <div v-if="hiddenGroups.length > 0" class="group-more">
        <button
          ref="triggerRef"
          class="group-action group-more-btn"
          type="button"
          aria-haspopup="menu"
          :aria-expanded="moreOpen"
          @click.stop="toggleMore"
        >
          更多 {{ hiddenGroups.length }}
        </button>
      </div>
      <span class="group-bar-spacer" />
      <button class="group-action" type="button" @click="$emit('create')">+ 新建分组</button>
      <button class="group-action" type="button" @click="$emit('manage')">管理</button>
    </div>
    <!-- 菜单放在滚动容器外，避免被 .group-bar 的 overflow 裁剪。 -->
    <div
      v-if="moreOpen"
      ref="menuRef"
      class="group-more-menu"
      role="menu"
      aria-label="更多分组"
      @keydown="onMenuKeydown"
    >
      <button
        v-for="group in hiddenGroups"
        :key="group.id"
        class="group-more-item"
        type="button"
        role="menuitem"
        @click="pick(group.id)"
      >
        <span>{{ group.name }}</span>
        <b>{{ group.count }}</b>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AdminRosterGroup } from '@/api'

const props = defineProps<{
  groups: AdminRosterGroup[]
  groupId: string
  total: number
}>()

const emit = defineEmits<{
  (event: 'update:groupId', value: string): void
  (event: 'create'): void
  (event: 'manage'): void
}>()

const moreOpen = ref(false)
const wrapRef = ref<HTMLElement>()
const triggerRef = ref<HTMLButtonElement>()
const menuRef = ref<HTMLElement>()

/** 前 3 个用户组；当前选中组若在“更多”里，保留在可见区且不计入更多。 */
const visibleChips = computed(() => {
  const first = props.groups.slice(0, 3)
  if (!props.groupId || first.some((group) => group.id === props.groupId)) return first
  const selected = props.groups.find((group) => group.id === props.groupId)
  return selected ? [...first, selected] : first
})

const hiddenGroups = computed(() => {
  const shown = new Set(visibleChips.value.map((group) => group.id))
  return props.groups.filter((group) => !shown.has(group.id))
})

function focusFirstItem() {
  menuRef.value?.querySelector<HTMLButtonElement>('.group-more-item')?.focus()
}

async function toggleMore() {
  if (moreOpen.value) {
    closeMore(true)
    return
  }
  moreOpen.value = true
  await nextTick()
  focusFirstItem()
}

function closeMore(returnFocus = false) {
  if (!moreOpen.value) return
  moreOpen.value = false
  if (returnFocus) triggerRef.value?.focus()
}

function pick(groupId: string) {
  closeMore(true)
  if (groupId !== props.groupId) emit('update:groupId', groupId)
}

/** Disclosure 模式的键盘操作：方向键在菜单项间循环，Esc 关闭并回到触发按钮。 */
function onMenuKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    closeMore(true)
    return
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const items = [
    ...(menuRef.value?.querySelectorAll<HTMLButtonElement>('.group-more-item') ?? [])
  ]
  if (items.length === 0) return
  event.preventDefault()
  const current = items.indexOf(document.activeElement as HTMLButtonElement)
  const delta = event.key === 'ArrowDown' ? 1 : -1
  const next = (current + delta + items.length) % items.length
  items[next].focus()
}

function onDocumentClick(event: MouseEvent) {
  if (!moreOpen.value) return
  if (wrapRef.value && !wrapRef.value.contains(event.target as Node)) closeMore(false)
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && moreOpen.value) closeMore(true)
}

watch(
  () => props.groupId,
  () => {
    closeMore(false)
  }
)

onMounted(() => {
  document.addEventListener('click', onDocumentClick)
  document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick)
  document.removeEventListener('keydown', onKeydown)
})
</script>
