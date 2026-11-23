<script setup lang="ts">
import type { CheckStatus } from '../../shared/types'
import { STATUS_BG, STATUS_LABEL, STATUS_TEXT } from '../lib/ui'

defineProps<{ status: CheckStatus }>()
</script>

<template>
  <span class="chip shrink-0" :class="STATUS_TEXT[status]">
    <span class="relative flex size-2">
      <span v-if="status === 'down' || status === 'late'" class="absolute inset-0 animate-ping rounded-full opacity-60" :class="STATUS_BG[status]" />
      <span class="relative size-2 rounded-full" :class="STATUS_BG[status]" />
    </span>
    {{ STATUS_LABEL[status] }}
  </span>
</template>
