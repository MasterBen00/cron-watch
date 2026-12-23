<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { AdminCheck, CheckInput, CheckStatus } from '../../shared/types'
import { humanSeconds } from '../../shared/schedule'
import CheckForm from '../components/CheckForm.vue'
import PingStrip from '../components/PingStrip.vue'
import SnippetsPanel from '../components/SnippetsPanel.vue'
import StatusPill from '../components/StatusPill.vue'
import { ApiError, api, type AdminConfig } from '../lib/api'
import { phase } from '../lib/session'
import { STATUS_BG, STATUS_LABEL, formatDateTime, formatDurationMs, timeAgo } from '../lib/ui'

const checks = ref<AdminCheck[]>([])
const config = ref<AdminConfig | null>(null)
const loaded = ref(false)
const now = ref(Date.now())
const message = ref<{ type: 'ok' | 'error'; text: string } | null>(null)
const editing = ref<AdminCheck | 'new' | null>(null)
const saving = ref(false)
const openSnippets = ref<number | null>(null)
const search = ref('')
const statusFilter = ref<CheckStatus | 'all' | 'attention'>('all')

function flash(type: 'ok' | 'error', text: string) {
  message.value = { type, text }
  setTimeout(() => {
    if (message.value?.text === text) message.value = null
  }, 5000)
}

async function guard<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) phase.value = 'login'
    flash('error', e instanceof Error ? e.message : String(e))
  }
}

async function load() {
  const r = await guard(() => api.checks())
  if (r) {
    checks.value = r.checks
    now.value = Date.now()
  }
  loaded.value = true
}

let refresh: ReturnType<typeof setInterval> | undefined
let tick: ReturnType<typeof setInterval> | undefined
onMounted(async () => {
  await Promise.all([load(), guard(() => api.config()).then((c) => (config.value = c ?? null))])
  refresh = setInterval(() => document.visibilityState === 'visible' && load(), 30_000)
  tick = setInterval(() => (now.value = Date.now()), 15_000)
})
onUnmounted(() => {
  clearInterval(refresh)
  clearInterval(tick)
})

const ORDER: CheckStatus[] = ['down', 'late', 'up', 'new', 'paused']
const counts = computed(() => ORDER.map((s) => ({ status: s, n: checks.value.filter((c) => c.status === s).length })).filter((x) => x.n))
const visibleChecks = computed(() => {
  const query = search.value.trim().toLocaleLowerCase()
  return checks.value.filter((check) => {
    const filter = statusFilter.value
    const matchesStatus = filter === 'all' || filter === check.status ||
      (filter === 'attention' && (check.status === 'down' || check.status === 'late'))
    const matchesSearch = !query ||
      [check.name, check.description].some(value => value?.toLocaleLowerCase().includes(query))
    return matchesStatus && matchesSearch
  })
})

function clearFilters() {
  search.value = ''
  statusFilter.value = 'all'
}

const toInput = (c: AdminCheck): CheckInput => ({
  name: c.name,
  description: c.description,
  schedule: c.schedule,
  graceSeconds: c.graceSeconds,
  webhookUrl: c.webhookUrl,
  slowMultiplier: c.slowMultiplier,
})

async function save(value: CheckInput) {
  saving.value = true
  const target = editing.value
  const r = await guard(async () => {
    if (target === 'new') return (await api.createCheck(value)).id
    if (target) await api.updateCheck(target.id, value)
    return target?.id ?? 0
  })
  saving.value = false
  if (r !== undefined) {
    flash('ok', target === 'new' ? `Created ${value.name}. Add the ping URL to your job.` : `Saved ${value.name}`)
    editing.value = null
    if (target === 'new') openSnippets.value = r
    await load()
  }
}

async function togglePause(c: AdminCheck) {
  const ok = await guard(() => api.setPaused(c.id, !c.paused))
  if (ok) {
    flash('ok', `${c.paused ? 'Resumed' : 'Paused'} ${c.name}${c.paused ? ' (waiting for the next ping)' : ''}`)
    await load()
  }
}

async function remove(c: AdminCheck) {
  if (!confirm(`Delete "${c.name}" and all of its ping history? Jobs still pinging it will get 404s. This cannot be undone.`)) return
  const ok = await guard(() => api.deleteCheck(c.id))
  if (ok) {
    flash('ok', `Deleted ${c.name}`)
    if (editing.value !== 'new' && editing.value?.id === c.id) editing.value = null
    await load()
  }
}

async function testAlert() {
  const r = await guard(() => api.testAlert())
  if (r) {
    const failed = r.results.filter((x) => x.error)
    if (failed.length) flash('error', failed.map((f) => `${f.channel}: ${f.error}`).join('; '))
    else flash('ok', `Test alert sent via ${r.results.map((x) => x.channel).join(', ')}`)
  }
}

function startEdit(c: AdminCheck | 'new') {
  editing.value = c
  window.scrollTo({ top: 0, behavior: 'smooth' })
}
</script>

<template>
  <div class="space-y-6">
    <section class="flex flex-wrap items-end justify-between gap-4">
      <div class="min-w-0">
        <p class="eyebrow">Dead man's switch</p>
        <h1 class="mt-2 font-display text-3xl font-semibold tracking-tight sm:text-4xl">
          <span class="text-gradient">Checks</span>
        </h1>
        <div v-if="counts.length" class="mt-3 flex flex-wrap gap-1.5">
          <span v-for="c in counts" :key="c.status" class="chip">
            <span class="size-2 rounded-full" :class="STATUS_BG[c.status]" />{{ c.n }} {{ STATUS_LABEL[c.status] }}
          </span>
        </div>
      </div>
      <div class="flex flex-wrap gap-2">
        <button class="btn btn-ghost btn-sm" @click="testAlert">Test alert</button>
        <button class="btn btn-primary btn-sm" @click="startEdit('new')">+ New check</button>
      </div>
    </section>

    <p v-if="config && !config.channels.length" class="card px-5 py-3 text-sm text-warn">
      No alert channel configured. Set <code class="font-mono">TELEGRAM_BOT_TOKEN</code> + <code class="font-mono">TELEGRAM_CHAT_ID</code> or
      <code class="font-mono">ALERT_WEBHOOK_URL</code> (per-check webhooks still work).
    </p>

    <Transition enter-from-class="opacity-0 -translate-y-1" enter-active-class="transition" leave-active-class="transition" leave-to-class="opacity-0">
      <p v-if="message" class="card px-5 py-3 text-sm break-words" :class="message.type === 'ok' ? 'text-ok' : 'text-danger'" role="status">
        {{ message.text }}
      </p>
    </Transition>

    <section v-if="editing" class="card card-glow px-5 py-6 sm:px-8">
      <CheckForm
        :key="editing === 'new' ? 'new' : editing.id"
        :title="editing === 'new' ? 'New check' : `Edit ${editing.name}`"
        :initial="editing === 'new' ? null : toInput(editing)"
        :default-timezone="config?.defaultTimezone ?? 'Asia/Dhaka'"
        :busy="saving"
        @submit="save"
        @cancel="editing = null"
      />
    </section>

    <section v-if="loaded" class="card overflow-hidden">
      <div v-if="checks.length || search || statusFilter !== 'all'" class="space-y-3 border-b border-line p-4 sm:px-7">
        <div class="grid gap-3 sm:grid-cols-2">
          <label class="text-sm">
            Search checks
            <input v-model="search" type="search" class="field mt-1" placeholder="Name or description" />
          </label>
          <label class="text-sm">
            Status
            <select v-model="statusFilter" class="field mt-1">
              <option value="all">All statuses</option>
              <option value="attention">Needs attention (down or late)</option>
              <option v-for="status in ORDER" :key="status" :value="status">{{ STATUS_LABEL[status] }}</option>
            </select>
          </label>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p role="status" class="text-sm text-muted">Showing {{ visibleChecks.length }} of {{ checks.length }} checks</p>
          <button v-if="search || statusFilter !== 'all'" type="button" class="btn btn-ghost btn-sm" @click="clearFilters">Clear filters</button>
        </div>
      </div>
      <ul class="divide-y divide-line">
        <li v-for="c in visibleChecks" :key="c.id" class="px-4 py-5 sm:px-7">
          <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
            <div class="min-w-0 flex-1">
              <RouterLink :to="`/checks/${c.id}`" class="block truncate font-display text-lg font-semibold tracking-tight hover:underline">
                {{ c.name }}
              </RouterLink>
              <p class="truncate font-mono text-xs text-faint" :title="c.scheduleText">
                {{ c.scheduleText }} · grace {{ humanSeconds(c.graceSeconds) }}
              </p>
            </div>
            <StatusPill :status="c.status" />
          </div>

          <div class="mt-4">
            <PingStrip :points="c.recent" />
          </div>

          <dl class="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 font-mono text-[0.6875rem] sm:grid-cols-4">
            <div class="min-w-0">
              <dt class="tracking-[0.12em] text-faint uppercase">Last ping</dt>
              <dd class="mt-0.5 truncate text-fg" :title="c.lastPingAt ? formatDateTime(c.lastPingAt, true) : ''">
                {{ timeAgo(c.lastPingAt, now) }}<span v-if="c.lastPingKind === 'fail'" class="text-danger"> · failed</span>
              </dd>
            </div>
            <div class="min-w-0">
              <dt class="tracking-[0.12em] text-faint uppercase">Next expected</dt>
              <dd class="mt-0.5 truncate text-fg">
                <template v-if="c.paused">—</template>
                <template v-else-if="c.startedAt && (!c.lastPingAt || c.startedAt >= c.lastPingAt)">running…</template>
                <template v-else-if="c.nextDueAt">{{ formatDateTime(c.nextDueAt) }}</template>
                <template v-else>after first ping</template>
              </dd>
            </div>
            <div class="min-w-0">
              <dt class="tracking-[0.12em] text-faint uppercase">Due</dt>
              <dd class="mt-0.5 truncate text-fg">{{ c.nextDueAt && !c.paused ? timeAgo(c.nextDueAt, now) : '—' }}</dd>
            </div>
            <div class="min-w-0">
              <dt class="tracking-[0.12em] text-faint uppercase">Last run</dt>
              <dd class="mt-0.5 truncate text-fg">{{ formatDurationMs(c.lastDurationMs) }}</dd>
            </div>
          </dl>

          <div class="mt-4 flex flex-wrap gap-1.5">
            <button class="btn btn-ghost btn-sm" @click="openSnippets = openSnippets === c.id ? null : c.id">
              {{ openSnippets === c.id ? 'Hide setup' : 'Setup' }}
            </button>
            <RouterLink :to="`/checks/${c.id}`" class="btn btn-ghost btn-sm">History</RouterLink>
            <button class="btn btn-ghost btn-sm" @click="startEdit(c)">Edit</button>
            <button class="btn btn-ghost btn-sm" @click="togglePause(c)">{{ c.paused ? 'Resume' : 'Pause' }}</button>
            <button class="btn btn-danger btn-sm" @click="remove(c)">Delete</button>
          </div>

          <div v-if="openSnippets === c.id" class="mt-5 border-t border-line pt-5">
            <SnippetsPanel :token="c.token" :public-id="c.publicId" :schedule="c.schedule" :name="c.name" />
          </div>
        </li>
        <li v-if="!checks.length" class="px-7 py-12 text-center">
          <p class="font-display text-xl font-semibold">No checks yet</p>
          <p class="mt-2 text-sm text-muted">Create one, then have your job hit its ping URL every time it runs.</p>
          <button class="btn btn-primary btn-sm mt-5" @click="startEdit('new')">+ New check</button>
        </li>
        <li v-else-if="!visibleChecks.length" class="px-7 py-12 text-center text-muted">
          No checks match your filters.
        </li>
      </ul>
    </section>
    <div v-else class="h-40 animate-pulse rounded-[28px] bg-surface/60" />

    <p class="flex flex-wrap items-center gap-x-4 gap-y-2 font-mono text-[0.6875rem] text-faint">
      <span class="inline-flex items-center gap-1.5"><span class="size-2.5 rounded-[3px] bg-up" />on time</span>
      <span class="inline-flex items-center gap-1.5"><span class="size-2.5 rounded-[3px] bg-degraded" />late</span>
      <span class="inline-flex items-center gap-1.5"><span class="size-2.5 rounded-[3px] bg-down" />failed</span>
      <span class="inline-flex items-center gap-1.5"><span class="size-2.5 rounded-[3px] bg-down/30 ring-1 ring-inset ring-down" />missed</span>
    </p>
  </div>
</template>
