<script setup lang="ts">
import { ref } from 'vue'
import { copyText } from '../lib/ui'

const props = defineProps<{ text: string; label?: string }>()
const copied = ref(false)

async function copy() {
  if (await copyText(props.text)) {
    copied.value = true
    setTimeout(() => (copied.value = false), 1500)
  }
}
</script>

<template>
  <button type="button" class="btn btn-ghost btn-sm shrink-0" @click="copy">{{ copied ? 'Copied' : (label ?? 'Copy') }}</button>
</template>
