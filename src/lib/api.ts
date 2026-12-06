import type { AdminCheck, CheckInput, PingEntry, TimedRun } from '../../shared/types'

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message)
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    cache: 'no-store',
    credentials: 'same-origin',
    ...init,
    headers: init.body ? { 'content-type': 'application/json', ...init.headers } : init.headers,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError((data as { error?: string }).error || `HTTP ${res.status}`, res.status)
  return data as T
}

const post = <T>(path: string, body: unknown = {}) => request<T>(path, { method: 'POST', body: JSON.stringify(body) })

export interface AdminConfig {
  defaultTimezone: string
  cooldownMinutes: number
  channels: string[]
}

export const api = {
  session: () => request<{ configured: boolean; authenticated: boolean }>('/api/admin/session'),
  login: (password: string) => post<{ ok: true }>('/api/admin/login', { password }),
  logout: () => post<{ ok: true }>('/api/admin/logout'),
  logoutAll: () => post<{ ok: true }>('/api/admin/logout-all'),
  config: () => request<AdminConfig>('/api/admin/config'),
  checks: () => request<{ now: number; checks: AdminCheck[] }>('/api/admin/checks'),
  check: (id: number) => request<{ now: number; check: AdminCheck }>(`/api/admin/checks/${id}`),
  createCheck: (c: CheckInput) => post<{ id: number; check: AdminCheck }>('/api/admin/checks', c),
  updateCheck: (id: number, c: CheckInput) =>
    request<{ ok: true }>(`/api/admin/checks/${id}`, { method: 'PUT', body: JSON.stringify(c) }),
  setPaused: (id: number, paused: boolean) => post<{ ok: true }>(`/api/admin/checks/${id}/pause`, { paused }),
  rotateToken: (id: number) => post<{ token: string }>(`/api/admin/checks/${id}/rotate-token`),
  deleteCheck: (id: number) =>
    request<{ ok: true }>(`/api/admin/checks/${id}`, { method: 'DELETE', headers: { 'content-type': 'application/json' } }),
  pings: (id: number, before?: number) =>
    request<{ pings: PingEntry[]; hasMore: boolean; timedRuns?: TimedRun[] }>(`/api/admin/checks/${id}/pings${before ? `?before=${before}` : ''}`),
  testAlert: () => post<{ results: { channel: string; error?: string }[] }>('/api/admin/test-alert'),
}
