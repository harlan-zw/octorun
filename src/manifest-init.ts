import type { PresetName } from './config.ts'
import type { Result } from './types.ts'
import { createServer } from 'node:http'
import { err, ok } from './types.ts'

export interface AppManifestOptions {
  name: string
  url: string
  callbackUrl: string
  webhookUrl?: string
  presets?: readonly PresetName[]
  enableWrite?: boolean
}

export interface ConvertedGitHubApp {
  appId: number
  slug: string
  name: string
  pem: string
  webhookSecret: string
  htmlUrl: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Generates a least-privilege GitHub App manifest for the chosen presets.
 * Write permissions (`contents: write`) are omitted unless explicitly enabled.
 */
export function buildGitHubAppManifest(options: AppManifestOptions): Record<string, unknown> {
  const presets = options.presets ?? ['adversarial-review']
  const needsWrite = options.enableWrite === true || presets.includes('scoped-repair') || presets.includes('conflict-resolution')
  const defaultEvents = ['pull_request', 'issue_comment', 'pull_request_review_comment', 'check_run']
  const defaultPermissions: Record<string, string> = {
    contents: needsWrite ? 'write' : 'read',
    pull_requests: 'write',
    issues: 'write',
    checks: 'write',
    metadata: 'read',
  }
  return {
    name: options.name.slice(0, 34),
    url: options.url,
    redirect_url: options.callbackUrl,
    public: false,
    default_events: defaultEvents,
    default_permissions: defaultPermissions,
    ...(options.webhookUrl ? { hook_attributes: { url: options.webhookUrl, active: true } } : { hook_attributes: { url: options.url, active: false } }),
  }
}

/** Exchanges a one-time GitHub App Manifest callback code for App credentials. */
export async function exchangeAppManifestCode(options: {
  code: string
  apiUrl?: string
  fetch?: typeof globalThis.fetch
}): Promise<Result<ConvertedGitHubApp>> {
  if (!/^[\w-]{8,200}$/.test(options.code))
    return err({ _tag: 'Configuration', message: 'Invalid GitHub App Manifest conversion code.' })
  const apiUrl = (options.apiUrl ?? 'https://api.github.com').replace(/\/$/, '')
  const transport = options.fetch ?? globalThis.fetch
  const response = await transport(`${apiUrl}/app-manifests/${encodeURIComponent(options.code)}/conversions`, {
    method: 'POST',
    headers: { 'accept': 'application/vnd.github+json', 'user-agent': 'octorun', 'x-github-api-version': '2022-11-28' },
    redirect: 'error',
  }).then(ok, () => err({ _tag: 'Transient', message: 'GitHub App Manifest conversion request failed.' }))
  if (response._tag === 'Err')
    return response
  if (!response.value.ok)
    return err({ _tag: 'Authorization', message: `GitHub rejected the App Manifest code (HTTP ${response.value.status}).` })
  const body = await response.value.json().then(ok, () => err({ _tag: 'Permanent', message: 'GitHub returned invalid JSON during App Manifest conversion.' }))
  if (body._tag === 'Err')
    return body
  const data = body.value
  if (!isRecord(data) || typeof data.id !== 'number' || !Number.isSafeInteger(data.id) || data.id <= 0
    || typeof data.slug !== 'string' || typeof data.name !== 'string'
    || typeof data.pem !== 'string' || !data.pem.includes('PRIVATE KEY')
    || typeof data.webhook_secret !== 'string' || typeof data.html_url !== 'string') {
    return err({ _tag: 'Permanent', message: 'GitHub returned incomplete App credentials from manifest conversion.' })
  }
  return ok({
    appId: data.id,
    slug: data.slug,
    name: data.name,
    pem: data.pem,
    webhookSecret: data.webhook_secret,
    htmlUrl: data.html_url,
  })
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

/**
 * Starts a one-shot loopback HTTP server that posts the GitHub App Manifest to GitHub
 * and resolves once the operator finishes the 1-click browser creation step.
 */
export async function startManifestSetupServer(options: {
  appName?: string
  organization?: string
  webhookUrl?: string
  presets?: readonly PresetName[]
  enableWrite?: boolean
  apiUrl?: string
  githubWebUrl?: string
  fetch?: typeof globalThis.fetch
}): Promise<{ url: string, waitForApp: Promise<Result<ConvertedGitHubApp>>, close: () => Promise<void> }> {
  const githubWebUrl = (options.githubWebUrl ?? 'https://github.com').replace(/\/$/, '')
  const actionUrl = options.organization
    ? `${githubWebUrl}/organizations/${encodeURIComponent(options.organization)}/settings/apps/new`
    : `${githubWebUrl}/settings/apps/new`

  let resolveApp!: (result: Result<ConvertedGitHubApp>) => void
  let settled = false
  const settle = (result: Result<ConvertedGitHubApp>) => {
    if (settled)
      return
    settled = true
    resolveApp(result)
  }
  const waitForApp = new Promise<Result<ConvertedGitHubApp>>((resolve) => {
    resolveApp = resolve
  })

  const server = createServer((req, res) => {
    const address = server.address()
    const port = address && typeof address !== 'string' ? address.port : 0
    const origin = `http://127.0.0.1:${port}`
    const parsed = new URL(req.url ?? '/', origin)

    if (req.method === 'GET' && parsed.pathname === '/') {
      const manifest = buildGitHubAppManifest({
        name: options.appName ?? 'octorun-reviewer',
        url: origin,
        callbackUrl: `${origin}/callback`,
        ...(options.webhookUrl ? { webhookUrl: options.webhookUrl } : {}),
        ...(options.presets ? { presets: options.presets } : {}),
        ...(options.enableWrite ? { enableWrite: options.enableWrite } : {}),
      })
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Create Octorun GitHub App</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:64px auto;padding:0 16px"><h1>Create Octorun GitHub App</h1><p>One click creates a private GitHub App with least-privilege permissions for Octorun.</p><form method="post" action="${escapeHtml(actionUrl)}"><input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}"><button type="submit" style="padding:10px 18px;font-size:15px;cursor:pointer">Create GitHub App</button></form></body></html>`
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
      return
    }

    if (req.method === 'GET' && parsed.pathname === '/callback') {
      const code = parsed.searchParams.get('code') ?? ''
      void exchangeAppManifestCode({ code, ...(options.apiUrl ? { apiUrl: options.apiUrl } : {}), ...(options.fetch ? { fetch: options.fetch } : {}) }).then((result) => {
        if (result._tag === 'Err') {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(`App creation failed: ${result.error.message}`)
          settle(result)
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html lang="en"><body style="font-family:system-ui,sans-serif;max-width:520px;margin:64px auto"><h1>Octorun App Created</h1><p>App ID: <code>${result.value.appId}</code>. Install the App on your repository at <a href="${escapeHtml(result.value.htmlUrl)}">${escapeHtml(result.value.htmlUrl)}</a>, then return to your terminal.</p></body></html>`)
        settle(result)
      })
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Manifest setup server did not bind to a local port.')

  return {
    url: `http://127.0.0.1:${address.port}`,
    waitForApp,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  }
}
