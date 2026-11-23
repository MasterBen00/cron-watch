<script setup lang="ts">
import { computed } from 'vue'
import type { StripPoint } from '../../shared/types'
import { STRIP_BG, STRIP_LABEL, formatDateTime } from '../lib/ui'

const props = withDefaults(defineProps<{ points: StripPoint[]; slots?: number }>(), { slots: 40 })

/** Newest on the right; empty slots pad the left so every strip lines up. */
const cells = computed(() => {
  const pts = props.points.slice(-props.slots)
  return [...Array<null>(props.slots - pts.length).fill(null), ...pts]
})

const title = (p: StripPoint) =>
  `${STRIP_LABEL[p.state]} · ${formatDateTime(p.ts)}${p.exitCode != null ? ` · exit ${p.exitCode}` : ''}`
</script>

<template>
  <div class="flex h-7 w-full items-stretch gap-[2px]" role="img" :aria-label="`Last ${points.length} runs`">
    <span
      v-for="(p, i) in cells"
      :key="i"
      class="min-w-0 flex-1 rounded-[3px] transition-transform hover:scale-y-110"
      :class="p ? STRIP_BG[p.state] : 'bg-nodata'"
      :title="p ? title(p) : 'No data'"
    />
  </div>
</template>
