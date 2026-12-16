<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import LogoMark from './components/LogoMark.vue'
import ThemeToggle from './components/ThemeToggle.vue'
import { api } from './lib/api'
import { logout, logoutEverywhere, phase, refreshSession } from './lib/session'

const password = ref('')
const loginError = ref<string | null>(null)
const busy = ref(false)

const route = useRoute()
const demo = computed(() => route.name === 'demo')
watch(demo, (showDemo) => {
  if (!showDemo && phase.value === 'loading') void refreshSession()
}, { immediate: true })

async function login() {
  busy.value = true
  loginError.value = null
  try {
    await api.login(password.value)
    password.value = ''
    phase.value = 'ready'
  } catch (e) {
    loginError.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="mx-auto flex min-h-dvh w-full max-w-5xl flex-col px-4 sm:px-6">
    <header class="flex items-center justify-between gap-3 py-5 sm:py-7">
      <RouterLink to="/" class="group flex min-w-0 items-center gap-3">
        <LogoMark class="size-9 shrink-0 transition-transform group-hover:-rotate-6" />
        <span class="min-w-0 leading-tight">
          <span class="block font-display text-lg font-semibold tracking-tight">Cron Watch</span>
          <span class="block truncate font-mono text-[0.6875rem] tracking-[0.14em] text-faint uppercase">Dead man's switch</span>
        </span>
      </RouterLink>
      <div class="flex shrink-0 items-center gap-2">
        <button v-if="!demo && phase === 'ready'" class="btn btn-ghost btn-sm hidden sm:inline-flex" @click="logoutEverywhere">Sign out everywhere</button>
        <button v-if="!demo && phase === 'ready'" class="btn btn-ghost btn-sm" @click="logout">Sign out</button>
        <ThemeToggle />
      </div>
    </header>

    <main class="flex-1 pb-16">
      <RouterView v-if="demo" />
      <section v-else-if="phase === 'login'" class="card card-glow rise mx-auto mt-6 max-w-md px-6 py-8 sm:px-7">
        <p class="eyebrow">Admin</p>
        <h1 class="mt-2 font-display text-3xl font-semibold tracking-tight">Sign in</h1>
        <p class="mt-2 text-sm text-muted">Every scheduled job checks in here. If one goes quiet, you hear about it.</p>
        <form class="mt-6 space-y-4" @submit.prevent="login">
          <label class="block">
            <span class="eyebrow">Password</span>
            <input v-model="password" type="password" class="field mt-2" autocomplete="current-password" required autofocus />
          </label>
          <p v-if="loginError" class="text-sm text-danger" role="alert">{{ loginError }}</p>
          <button class="btn btn-primary w-full" :disabled="busy || !password">{{ busy ? 'Signing in…' : 'Sign in' }}</button>
        </form>
        <RouterLink class="btn btn-ghost mt-3 w-full" to="/demo">Try a missed check-in</RouterLink>
      </section>

      <section v-else-if="phase === 'unconfigured'" class="card mx-auto mt-6 max-w-lg px-6 py-8 sm:px-7">
        <p class="eyebrow">Admin</p>
        <h1 class="mt-2 font-display text-2xl font-semibold">Not configured</h1>
        <p class="mt-3 text-muted">
          Set the <code class="font-mono text-fg">ADMIN_PASSWORD</code> and <code class="font-mono text-fg">SESSION_SECRET</code> Worker
          secrets to enable Cron Watch.
        </p>
        <RouterLink class="btn btn-ghost mt-3" to="/demo">Try a missed check-in</RouterLink>
      </section>

      <RouterView v-else-if="phase === 'ready'" />

      <div v-else class="h-40 animate-pulse rounded-[28px] bg-surface/60" />
    </main>

    <footer class="flex flex-col items-center justify-between gap-2 border-t border-line py-6 text-sm text-muted sm:flex-row">
      <span>
        Made by
        <a href="https://baniamin.com" class="font-medium text-fg underline-offset-4 hover:underline">Baniamin Shams</a>
      </span>
      <span class="font-mono text-[0.6875rem] tracking-[0.14em] text-faint uppercase">cron.baniamin.com</span>
    </footer>
  </div>
</template>
