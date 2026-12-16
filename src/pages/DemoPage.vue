<script setup lang="ts">
import { computed, ref } from 'vue'
import { applyPing, decideAlert, evaluate, type CheckState } from '../../worker/lib/lateness'
import StatusPill from '../components/StatusPill.vue'

// Exercise the same transitions as the scheduler, with a local clock and no deliveries.
const job: CheckState = {
  schedule: { kind: 'period', periodSeconds: 300 }, graceSeconds: 120,
  paused: false, startedAt: null, lastPingAt: null, lastPingKind: null, nextDueAt: null,
}
const firstPing = applyPing(job, 'success', 0).state
const steps = [
  { minute: 0, title: 'Backup completed', detail: 'The next check-in is due at 09:05.', action: 'Skip one check-in' },
  { minute: 6, title: 'Check-in is late', detail: 'One minute of grace remains. No alert yet.', action: 'Advance past grace' },
  { minute: 8, title: 'Backup missed', detail: 'The deadline passed. Further misses keep this incident open.', action: 'Wait another minute' },
  { minute: 9, title: 'Still waiting', detail: 'The same incident is open. No duplicate alert.', action: 'Restore check-in' },
  { minute: 10, title: 'Backup resumed', detail: 'The job checked in successfully. The next run is due at 09:15.', action: 'Run again' },
]
let lastAlertState: 'up' | 'down' | null = null
let lastAlertAt: number | null = null
const timeline = steps.map((step) => {
  const now = step.minute * 60_000
  const state = step.minute === 10 ? applyPing(firstPing, 'success', now).state : firstPing
  const status = evaluate(state, now)
  const alert = decideAlert({ next: status, now, lastAlertState, lastAlertAt, cooldownMs: 300_000 })
  if (alert) {
    lastAlertState = alert === 'down' ? 'down' : 'up'
    lastAlertAt = now
  }
  return { ...step, status, alert }
})
const index = ref(0)
const current = computed(() => timeline[index.value]!)
</script>

<template>
  <section class="rise mx-auto max-w-2xl pt-4 sm:pt-10">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <p class="eyebrow">Interactive demo</p>
      <RouterLink class="btn btn-ghost btn-sm" to="/">Back to Cron Watch</RouterLink>
    </div>
    <h1 class="mt-4 font-display text-4xl font-semibold tracking-tight">What if a backup stops?</h1>
    <p class="mt-3 text-muted">Advance a simulated clock. This demo runs in your browser and sends no alerts.</p>
    <div class="card card-glow mt-6 p-5 sm:p-8">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <h2 class="font-mono text-lg font-semibold">orders-backup</h2>
        <StatusPill :status="current.status" />
      </div>
      <p class="mt-2 text-sm text-muted">Every 5 minutes · 2 minutes of grace</p>
      <div aria-live="polite" aria-atomic="true" class="my-6 border-y border-line py-5">
        <h3 class="font-display text-2xl font-bold">{{ current.title }}</h3>
        <p class="mt-2 text-muted">{{ current.detail }}</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <button class="btn btn-primary" @click="index = (index + 1) % timeline.length">{{ current.action }}</button>
        <button v-if="index && index < timeline.length - 1" class="btn btn-ghost" @click="index = 0">Reset</button>
      </div>
    </div>
    <h2 class="eyebrow mt-8">Event log</h2>
    <ol class="mt-3 divide-y divide-line">
      <li v-for="entry in timeline.slice(0, index + 1)" :key="entry.minute" class="flex flex-wrap items-center gap-3 py-3 text-sm">
        <span class="font-mono text-muted">09:{{ String(entry.minute).padStart(2, '0') }}</span>
        {{ entry.title }}
        <span v-if="entry.alert" class="chip ml-auto" :class="entry.alert === 'down' ? 'text-danger' : 'text-ok'">
          {{ entry.alert === 'down' ? 'Down alert' : 'Recovery alert' }}
        </span>
      </li>
    </ol>
  </section>
</template>
