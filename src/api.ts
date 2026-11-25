import type { ApprovalRequest, StateView } from './types'

export const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? 'http://localhost:8787'

declare const __CS_TOKEN__: string
const TOKEN = typeof __CS_TOKEN__ === 'string' ? __CS_TOKEN__ : ''

export class ApiError extends Error {
  readonly code: string

  constructor(message: string, code = 'HTTP') {
    super(message)
    this.name = 'ApiError'
    this.code = code
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(8_000),
    })
  } catch (error) {
    throw new ApiError((error as Error).message, 'NETWORK')
  }

  // Read as text first: a connection cut mid-body makes json() reject, and the
  // old code turned that into a null state that later crashed the render.
  const text = await response.text().catch(() => '')
  let body: unknown = null
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
  }

  if (!response.ok) {
    const payload = body as { error?: string; message?: string } | null
    throw new ApiError(payload?.message ?? `API error ${response.status}`, payload?.error ?? 'HTTP')
  }
  if (body === null) throw new ApiError('The backend reply was empty or cut off', 'BAD_BODY')
  return body as T
}

export const api = {
  state: () => request<StateView>('/api/state'),

  approve: (id: string) =>
    request<{ request: ApprovalRequest; fill: ApprovalRequest['fill'] }>('/api/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    }),

  decline: (id: string) =>
    request<{ request: ApprovalRequest }>('/api/decline', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    }),
}
