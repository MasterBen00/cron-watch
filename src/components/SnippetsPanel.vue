<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Schedule } from '../../shared/types'
import { buildSnippets } from '../lib/snippets'
import CopyButton from './CopyButton.vue'

const props = defineProps<{ token: string; publicId: string; schedule: Schedule; name: string }>()

const origin = window.location.origin
const pingUrl = computed(() => `${origin}/ping/${props.token}`)
const badgeUrl = computed(() => `${origin}/api/badge/${props.publicId}.svg`)
const badgeMd = computed(() => `![${props.name.replace(/[[\]]/g, '')}](${badgeUrl.value})`)
const snippets = computed(() => buildSnippets(pingUrl.value, props.schedule))
const active = ref('curl')
const current = computed(() => snippets.value.find((s) => s.id === active.value) ?? snippets.value[0])
</script>

<template>
  <div class="space-y-4">
    <div>
      <p class="eyebrow">Ping URL <span class="normal-case tracking-normal text-faint">· keep it secret</span></p>
      <p v-if="!token" class="mt-2 text-sm text-danger" role="alert">
        This ping URL can't be shown: it was stored under a different TOKEN_SECRET / SESSION_SECRET, so it no longer
        works either. Rotate the ping URL to get a new one.
      </p>
      <div v-else class="mt-2 flex items-center gap-2">
        <code class="min-w-0 flex-1 rounded-2xl border border-line bg-surface-2 px-3 py-2.5 font-mono text-xs break-all">{{ pingUrl }}</code>
        <CopyButton :text="pingUrl" />
      </div>
      <p class="mt-2 font-mono text-[0.6875rem] text-faint">
        GET or POST · append <span class="text-muted">/start</span>, <span class="text-muted">/fail</span> or
        <span class="text-muted">/&lt;exit code&gt;</span> · POST body (first 10 KB) is saved as the run's log
      </p>
      <p class="mt-2 text-xs text-muted">For overlapping jobs, give each execution a unique ID and append the same <code>?run=your-id</code> to its start and result URLs.</p>
    </div>

    <div>
      <div class="flex flex-wrap gap-1.5" role="tablist">
        <button
          v-for="s in snippets"
          :key="s.id"
          type="button"
          role="tab"
          :aria-selected="active === s.id"
          class="btn btn-sm"
          :class="active === s.id ? 'btn-primary' : 'btn-ghost'"
          @click="active = s.id"
        >
          {{ s.label }}
        </button>
      </div>
      <div class="relative mt-3 overflow-hidden rounded-2xl border border-line bg-surface-2">
        <div class="absolute top-2 right-2"><CopyButton :text="current.code" /></div>
        <pre class="scroll-thin overflow-x-auto p-4 pr-24 font-mono text-xs leading-relaxed text-fg"><code>{{ current.code }}</code></pre>
      </div>
    </div>

    <div>
      <p class="eyebrow">Status badge <span class="normal-case tracking-normal text-faint">· public, doesn't reveal the token</span></p>
      <div class="mt-2 flex flex-wrap items-center gap-3">
        <img :src="badgeUrl" alt="Status badge" height="20" />
        <code class="min-w-0 flex-1 rounded-2xl border border-line bg-surface-2 px-3 py-2 font-mono text-xs break-all">{{ badgeMd }}</code>
        <CopyButton :text="badgeMd" />
      </div>
    </div>
  </div>
</template>
