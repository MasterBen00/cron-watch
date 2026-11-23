import { ref } from 'vue'
import { api } from './api'

/** App-wide admin session state; the whole UI sits behind the login. */
export const phase = ref<'loading' | 'login' | 'ready' | 'unconfigured'>('loading')

export async function refreshSession() {
  try {
    const s = await api.session()
    phase.value = !s.configured ? 'unconfigured' : s.authenticated ? 'ready' : 'login'
  } catch {
    phase.value = 'login'
  }
}

export async function logout() {
  await api.logout().catch(() => {})
  phase.value = 'login'
}

/** Revokes every admin session (other browsers and copied cookies too). */
export async function logoutEverywhere() {
  if (!confirm('Sign out on every device, including this one?')) return
  await api.logoutAll().catch(() => {})
  phase.value = 'login'
}
