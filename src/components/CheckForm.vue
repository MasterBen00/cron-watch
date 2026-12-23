<script setup lang="ts">
import { computed, reactive } from 'vue'
import { describeSchedule, scheduleError, upcoming } from '../../shared/schedule'
import type { CheckInput, Schedule } from '../../shared/types'
import { formatDateTime } from '../lib/ui'

const props = defineProps<{ initial?: CheckInput | null; busy?: boolean; title: string; defaultTimezone: string }>()
const emit = defineEmits<{ submit: [value: CheckInput]; cancel: [] }>()

type Unit = 60 | 3600 | 86400
const UNITS: { value: Unit; label: string }[] = [
  { value: 60, label: 'minutes' },
  { value: 3600, label: 'hours' },
  { value: 86400, label: 'days' },
]
/** 5400 s → { n: 90, unit: 60 }: the largest unit that divides evenly. */
function split(sec: number): { n: number; unit: Unit } {
  for (const unit of [86400, 3600, 60] as Unit[]) if (sec % unit === 0) return { n: sec / unit, unit }
  return { n: Math.max(1, Math.round(sec / 60)), unit: 60 }
}

const init = props.initial
const period = split(init?.schedule.kind === 'period' ? init.schedule.periodSeconds : 900)
const grace = split(init?.graceSeconds ?? 300)

const form = reactive({
  name: init?.name ?? '',
  description: init?.description ?? '',
  kind: (init?.schedule.kind ?? 'period') as Schedule['kind'],
  periodN: period.n,
  periodUnit: period.unit,
  cronExpr: init?.schedule.kind === 'cron' ? init.schedule.cronExpr : '0 3 * * *',
  timezone: init?.schedule.kind === 'cron' ? init.schedule.timezone : props.defaultTimezone,
  graceN: grace.n,
  graceUnit: grace.unit,
  webhookUrl: init?.webhookUrl ?? '',
  slowdownSeconds: init?.slowdownSeconds?.toString() ?? '',
  slowMultiplier: init?.slowMultiplier?.toString() ?? '',
})

const timezones: string[] = 'supportedValuesOf' in Intl ? Intl.supportedValuesOf('timeZone') : []

const schedule = computed<Schedule>(() =>
  form.kind === 'period'
    ? { kind: 'period', periodSeconds: Math.round(Number(form.periodN) * form.periodUnit) }
    : { kind: 'cron', cronExpr: form.cronExpr.trim(), timezone: form.timezone.trim() },
)
const error = computed(() => scheduleError(schedule.value))
const preview = computed(() => {
  if (error.value) return null
  return { text: describeSchedule(schedule.value), next: upcoming(schedule.value, Date.now(), 3) }
})

function submit() {
  if (error.value) return
  emit('submit', {
    name: form.name.trim(),
    description: form.description.trim() || null,
    schedule: schedule.value,
    graceSeconds: Math.round(Number(form.graceN) * form.graceUnit),
    webhookUrl: form.webhookUrl.trim() || null,
    slowdownSeconds: form.slowdownSeconds === '' ? null : Number(form.slowdownSeconds),
    slowMultiplier: form.slowMultiplier === '' ? null : Number(form.slowMultiplier),
  })
}
</script>

<template>
  <form class="space-y-5" @submit.prevent="submit">
    <h2 class="font-display text-2xl font-semibold tracking-tight">{{ title }}</h2>

    <div class="grid gap-4 sm:grid-cols-2">
      <label class="block">
        <span class="eyebrow">Name</span>
        <input v-model="form.name" class="field mt-2" required maxlength="80" placeholder="Nightly DB backup" />
      </label>
      <label class="block">
        <span class="eyebrow">Description</span>
        <input v-model="form.description" class="field mt-2" maxlength="500" placeholder="Optional" />
      </label>
    </div>

    <fieldset>
      <legend class="eyebrow">Schedule</legend>
      <div class="mt-2 inline-flex rounded-full border border-line bg-surface-2 p-1">
        <button
          v-for="k in (['period', 'cron'] as const)"
          :key="k"
          type="button"
          class="rounded-full px-4 py-2 text-sm font-medium transition-colors"
          :class="form.kind === k ? 'bg-signal text-white' : 'text-muted hover:text-fg'"
          @click="form.kind = k"
        >
          {{ k === 'period' ? 'Simple period' : 'Cron expression' }}
        </button>
      </div>

      <div v-if="form.kind === 'period'" class="mt-3 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3 sm:max-w-sm">
        <label class="block">
          <span class="sr-only">Every</span>
          <input v-model.number="form.periodN" class="field" type="number" min="1" step="1" required aria-label="Period" />
        </label>
        <select v-model.number="form.periodUnit" class="field" aria-label="Period unit">
          <option v-for="u in UNITS" :key="u.value" :value="u.value">{{ u.label }}</option>
        </select>
      </div>

      <div v-else class="mt-3 grid gap-3 sm:grid-cols-2">
        <label class="block">
          <span class="text-xs text-faint">minute hour day-of-month month day-of-week</span>
          <input v-model="form.cronExpr" class="field mt-1 font-mono text-sm" required maxlength="120" spellcheck="false" placeholder="0 3 * * *" />
        </label>
        <label class="block">
          <span class="text-xs text-faint">Time zone</span>
          <input v-model="form.timezone" class="field mt-1 font-mono text-sm" list="cw-timezones" required spellcheck="false" />
          <datalist id="cw-timezones">
            <option v-for="tz in timezones" :key="tz" :value="tz" />
          </datalist>
        </label>
      </div>

      <div class="mt-3 rounded-2xl border border-line bg-surface-2 px-4 py-3 text-sm" aria-live="polite">
        <p v-if="error" class="text-danger">{{ error }}</p>
        <template v-else-if="preview">
          <p class="font-medium">{{ preview.text }}</p>
          <p class="mt-1 font-mono text-xs text-faint">
            Next (your local time): {{ preview.next.map((t) => formatDateTime(t)).join(' · ') }}
          </p>
        </template>
      </div>
    </fieldset>

    <div class="grid gap-4 sm:grid-cols-2">
      <div>
        <span class="eyebrow">Grace period</span>
        <div class="mt-2 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3">
          <input v-model.number="form.graceN" class="field" type="number" min="1" step="1" required aria-label="Grace period" />
          <select v-model.number="form.graceUnit" class="field" aria-label="Grace unit">
            <option v-for="u in UNITS" :key="u.value" :value="u.value">{{ u.label }}</option>
          </select>
        </div>
        <p class="mt-1.5 text-xs text-faint">How long past the expected time before it counts as down.</p>
      </div>
      <label class="block">
        <span class="eyebrow">Extra webhook (optional)</span>
        <input v-model="form.webhookUrl" class="field mt-2 font-mono text-sm" type="url" maxlength="500" placeholder="https://…" />
        <span class="mt-1.5 block text-xs text-faint">Alerts for this check also go here (Discord-compatible JSON).</span>
      </label>
      <label class="block">
        <span class="eyebrow">Slowdown threshold (seconds)</span>
        <input v-model="form.slowdownSeconds" class="field mt-2" type="number" min="1" max="604800" step="1" placeholder="Off" />
        <span class="mt-1.5 block text-xs text-faint">Alert when a successful, timed run exceeds this duration.</span>
      </label>
      <label class="block">
        <span class="eyebrow">Slower than usual (times)</span>
        <input v-model="form.slowMultiplier" class="field mt-2" type="number" min="1.5" max="20" step="any" placeholder="Off" />
        <span class="mt-1.5 block text-xs text-faint">For example, 3 alerts when a run takes 3 times its usual duration and at least 30 seconds longer. Needs 5 earlier timed runs.</span>
      </label>
    </div>

    <div class="flex flex-wrap justify-end gap-2 pt-2">
      <button type="button" class="btn btn-ghost" @click="emit('cancel')">Cancel</button>
      <button type="submit" class="btn btn-primary" :disabled="busy || !!error">{{ busy ? 'Saving…' : 'Save check' }}</button>
    </div>
  </form>
</template>
