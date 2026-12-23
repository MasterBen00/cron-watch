<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import type { AdminCheck, PingEntry, TimedRun } from '../../shared/types'
import { humanSeconds } from '../../shared/schedule'
import PingStrip from '../components/PingStrip.vue'
import SnippetsPanel from '../components/SnippetsPanel.vue'
import StatusPill from '../components/StatusPill.vue'
import { ApiError, api } from '../lib/api'
import { phase } from '../lib/session'
import { KIND_LABEL, KIND_TEXT, formatDateTime, formatDurationMs, timeAgo } from '../lib/ui'

const props = defineProps<{ id: number }>()
const router = useRouter()

const check = ref<AdminCheck | null>(null)
const pings = ref<PingEntry[]>([])
const durations = ref<TimedRun[]>([])
const maxDuration = computed(() => Math.max(1, ...durations.value.map((p) => p.durationMs)))
const hasMore = ref(false)
const loadingMore = ref(false)
const error = ref<string | null>(null)
const now = ref(Date.now())
const showSetup = ref(false)

async function guard<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    error.value = null
    return await fn()
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) phase.value = 'login'
    if (e instanceof ApiError && e.status === 404) router.replace('/')
    error.value = e instanceof Error ? e.message : String(e)
  }
}

async function load() {
  const [c, p] = await Promise.all([guard(() => api.check(props.id)), guard(() => api.pings(props.id))])
  if (c) {
    check.value = c.check
    document.title = `${c.check.name} · Cron Watch`
  }
  if (p) {
    pings.value = p.pings
    durations.value = (p.timedRuns ?? []).slice().reverse()
    hasMore.value = p.hasMore
  }
  now.value = Date.now()
}

async function more() {
  const last = pings.value[pings.value.length - 1]
  if (!last) return
  loadingMore.value = true
  const p = await guard(() => api.pings(props.id, last.id))
  loadingMore.value = false
  if (p) {
    pings.value.push(...p.pings)
    hasMore.value = p.hasMore
  }
}

async function togglePause() {
  if (!check.value) return
  if (await guard(() => api.setPaused(props.id, !check.value!.paused))) await load()
}

async function rotate() {
  if (!confirm('Generate a new ping URL? The old one stops working immediately, so update your jobs.')) return
  const r = await guard(() => api.rotateToken(props.id))
  if (r && check.value) {
    check.value = { ...check.value, token: r.token }
    showSetup.value = true
  }
}

let refresh: ReturnType<typeof setInterval> | undefined
onMounted(async () => {
  await load()
  refresh = setInterval(() => document.visibilityState === 'visible' && load(), 30_000)
})
onUnmounted(() => clearInterval(refresh))
</script>

<template>
  <div class="space-y-6">
    <RouterLink to="/" class="eyebrow inline-flex items-center gap-1 hover:text-fg">← All checks</RouterLink>

    <p v-if="error" class="card px-5 py-3 text-sm text-danger" role="alert">{{ error }}</p>

    <template v-if="check">
      <section class="card card-glow px-5 py-6 sm:px-8">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="min-w-0 flex-1">
            <h1 class="font-display text-2xl font-semibold tracking-tight break-words sm:text-3xl">{{ check.name }}</h1>
            <p v-if="check.description" class="mt-1 text-sm text-muted">{{ check.description }}</p>
            <p class="mt-2 font-mono text-xs text-faint">
              {{ check.scheduleText }}<template v-if="check.schedule.kind === 'cron'"> · <span class="text-muted">{{ check.schedule.cronExpr }}</span></template>
            </p>
          </div>
          <StatusPill :status="check.status" />
        </div>

        <div class="mt-5"><PingStrip :points="check.recent" /></div>

        <dl class="mt-5 grid grid-cols-2 gap-x-4 gap-y-3 font-mono text-xs sm:grid-cols-4">
          <div class="min-w-0">
            <dt class="text-[0.6875rem] tracking-[0.12em] text-faint uppercase">Last ping</dt>
            <dd class="mt-0.5 truncate">{{ timeAgo(check.lastPingAt, now) }}</dd>
          </div>
          <div class="min-w-0">
            <dt class="text-[0.6875rem] tracking-[0.12em] text-faint uppercase">Next expected</dt>
            <dd class="mt-0.5 truncate">{{ check.nextDueAt && !check.paused ? formatDateTime(check.nextDueAt) : '—' }}</dd>
          </div>
          <div class="min-w-0">
            <dt class="text-[0.6875rem] tracking-[0.12em] text-faint uppercase">Grace</dt>
            <dd class="mt-0.5 truncate">{{ humanSeconds(check.graceSeconds) }}</dd>
          </div>
          <div class="min-w-0">
            <dt class="text-[0.6875rem] tracking-[0.12em] text-faint uppercase">Last run</dt>
            <dd class="mt-0.5 truncate">{{ formatDurationMs(check.lastDurationMs) }}</dd>
          </div>
        </dl>

        <div class="mt-5 flex flex-wrap gap-1.5">
          <button class="btn btn-ghost btn-sm" @click="showSetup = !showSetup">{{ showSetup ? 'Hide setup' : 'Setup & snippets' }}</button>
          <button class="btn btn-ghost btn-sm" @click="togglePause">{{ check.paused ? 'Resume' : 'Pause' }}</button>
          <button class="btn btn-ghost btn-sm" @click="rotate">New ping URL</button>
          <button class="btn btn-ghost btn-sm" @click="load">Refresh</button>
        </div>

        <div v-if="showSetup" class="mt-5 border-t border-line pt-5">
          <SnippetsPanel :token="check.token" :public-id="check.publicId" :schedule="check.schedule" :name="check.name" />
        </div>
      </section>

      <section v-if="durations.length" class="card px-5 py-5 sm:px-7">
        <h2 class="font-display text-xl font-semibold tracking-tight">Run duration</h2>
        <p class="mt-1 text-sm text-muted">Last {{ durations.length }} timed runs, oldest to newest. Tallest bar: {{ formatDurationMs(maxDuration) }}.</p>
        <div class="mt-4 flex h-24 items-end gap-1" aria-label="Run duration history" role="group">
          <div v-for="p in durations" :key="p.id" class="min-w-0 flex-1 rounded-t" :class="p.kind === 'fail' ? 'bg-danger' : 'bg-signal'"
            :style="{ height: `${Math.max(3, p.durationMs / maxDuration * 100)}%` }"
            :title="`${formatDateTime(p.ts)} · ${p.runId ?? 'Unlabelled run'} · ${formatDurationMs(p.durationMs)} · ${KIND_LABEL[p.kind]}`">
            <span class="sr-only">{{ formatDateTime(p.ts) }} · {{ formatDurationMs(p.durationMs) }} · {{ KIND_LABEL[p.kind] }}</span>
          </div>
        </div>
        <p v-if="check.slowdownSeconds" class="mt-2 text-xs text-faint">Slowdown alert threshold: {{ humanSeconds(check.slowdownSeconds) }}</p>
        <p v-if="check.slowMultiplier" class="mt-2 text-xs text-faint">Alerts when a run takes {{ check.slowMultiplier }}× its usual duration.</p>
      </section>

      <section class="card overflow-hidden">
        <div class="flex items-center justify-between gap-3 px-5 pt-5 sm:px-7">
          <h2 class="font-display text-xl font-semibold tracking-tight">History</h2>
          <span class="font-mono text-[0.6875rem] text-faint">newest first · last 500 / 30 days kept</span>
        </div>
        <ul class="mt-3 divide-y divide-line border-t border-line">
          <li v-for="p in pings" :key="p.id" class="px-5 py-3 sm:px-7">
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs">
              <span class="whitespace-nowrap text-muted" :title="new Date(p.ts).toISOString()">{{ formatDateTime(p.ts, true) }}</span>
              <span class="font-medium" :class="KIND_TEXT[p.kind]">{{ KIND_LABEL[p.kind] }}</span>
              <span v-if="p.late" class="text-warn">late</span>
              <span v-if="p.exitCode != null" :class="p.exitCode === 0 ? 'text-ok' : 'text-danger'">exit {{ p.exitCode }}</span>
              <span v-if="p.durationMs != null" class="text-fg">took {{ formatDurationMs(p.durationMs) }}</span>
              <span v-if="p.runId" class="break-all text-muted">run {{ p.runId }}</span>
              <span v-if="p.method" class="text-faint">{{ p.method }}</span>
              <span v-if="p.sourceIp" class="truncate text-faint">{{ p.sourceIp }}</span>
            </div>
            <details v-if="p.body" class="group mt-2">
              <summary class="cursor-pointer font-mono text-[0.6875rem] text-faint select-none hover:text-muted">
                {{ p.kind === 'missed' ? 'Reason' : `Log (${p.body.length.toLocaleString()} chars)` }}
              </summary>
              <pre class="scroll-thin mt-2 max-h-80 overflow-auto rounded-2xl border border-line bg-surface-2 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">{{ p.body }}</pre>
            </details>
          </li>
          <li v-if="!pings.length" class="px-7 py-10 text-center text-sm text-muted">No pings yet. Open "Setup & snippets" to wire up your job.</li>
        </ul>
        <div v-if="hasMore" class="border-t border-line px-5 py-4 text-center">
          <button class="btn btn-ghost btn-sm" :disabled="loadingMore" @click="more">{{ loadingMore ? 'Loading…' : 'Load older' }}</button>
        </div>
      </section>
    </template>
    <div v-else-if="!error" class="h-60 animate-pulse rounded-[28px] bg-surface/60" />
  </div>
</template>
