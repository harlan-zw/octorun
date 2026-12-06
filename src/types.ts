export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export interface JsonObject { [key: string]: JsonValue }

export interface Usage {
  inputTokens: number
  outputTokens: number
  cachedInputTokens?: number
  costUsd: number | null
}

export interface TaskFailure {
  _tag: 'Configuration' | 'Authorization' | 'Transient' | 'Capacity' | 'Permanent'
  message: string
  retryAt?: string
  usage?: Usage
}

export type Result<T, E = TaskFailure> = { _tag: 'Ok', value: T } | { _tag: 'Err', error: E }

export interface RepositoryRef {
  id: number
  fullName: string
  installationId: number
}

export interface Actor {
  id: number
  login: string
  kind: 'User' | 'Bot'
}

export const ok = <T>(value: T): Result<T, never> => ({ _tag: 'Ok', value })
export const err = <E = TaskFailure>(error: E): Result<never, E> => ({ _tag: 'Err', error })

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (depth > 32)
    return false
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return true
  if (typeof value === 'number')
    return Number.isFinite(value)
  if (Array.isArray(value))
    return value.every(item => isJsonValue(item, depth + 1))
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null)
      return false
    return Object.entries(value).every(([key, item]) => key !== '__proto__' && isJsonValue(item, depth + 1))
  }
  return false
}
