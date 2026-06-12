import { shell } from 'electron'
import http from 'http'
import crypto from 'crypto'
import type { AuthProviderInfo } from '../types'

interface OAuthResult {
  success: boolean
  accessToken?: string
  error?: string
}

const TIMEOUT_MS = 5 * 60 * 1000

export class OAuthHandler {
  private server: http.Server | null = null
  private state: string | null = null
  private port = 0
  private activePromise: Promise<OAuthResult> | null = null

  /**
   * Each call returns its own promise. To prevent parallel flows on the same
   * handler, the caller must allocate a fresh OAuthHandler per flow.
   */
  async startOAuthFlow(provider: AuthProviderInfo): Promise<OAuthResult> {
    if (this.activePromise) {
      return { success: false, error: 'OAuth flow already in progress' }
    }
    if (!provider.supportsOAuth || !provider.oauthAuthUrl) {
      return { success: false, error: `${provider.label} does not support OAuth` }
    }

    this.state = crypto.randomBytes(24).toString('base64url')

    const promise = this.runFlow(provider)
    this.activePromise = promise
    try { return await promise } finally { this.activePromise = null }
  }

  private async runFlow(provider: AuthProviderInfo): Promise<OAuthResult> {
    const redirectUri = await this.startCallbackServer(provider)
    if (!redirectUri) {
      return { success: false, error: 'Failed to start OAuth callback server' }
    }

    const params = new URLSearchParams({
      client_id: provider.oauthClientId ?? 'antigravity',
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: provider.oauthScopes?.join(' ') ?? '',
      state: this.state ?? '',
    })
    const authUrl = `${provider.oauthAuthUrl}?${params.toString()}`
    await shell.openExternal(authUrl)

    return new Promise<OAuthResult>((resolve) => {
      const timer = setTimeout(() => {
        this.stopCallbackServer()
        resolve({ success: false, error: `OAuth flow timed out (${TIMEOUT_MS / 60_000} min)` })
      }, TIMEOUT_MS)
      this.pendingResolve = (result) => {
        clearTimeout(timer)
        resolve(result)
      }
    })
  }

  private pendingResolve: ((result: OAuthResult) => void) | null = null

  cancelFlow(): void {
    if (this.pendingResolve) {
      this.pendingResolve({ success: false, error: 'OAuth flow cancelled' })
      this.pendingResolve = null
    }
    this.stopCallbackServer()
  }

  private startCallbackServer(provider: AuthProviderInfo): Promise<string | null> {
    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => {
        if (!req.url) return
        let url: URL
        try { url = new URL(req.url, `http://localhost:${this.port}`) } catch { return }

        if (url.pathname === '/callback') {
          const code = url.searchParams.get('code')
          const stateParam = url.searchParams.get('state')
          const error = url.searchParams.get('error')

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<html><body><h2>Authorization complete. You can close this tab.</h2></body></html>')

          if (this.pendingResolve) {
            const cb = this.pendingResolve
            this.pendingResolve = null
            this.stopCallbackServer()
            if (error) {
              cb({ success: false, error: error ?? 'Authorization denied by user' })
            } else if (!code) {
              cb({ success: false, error: 'No authorization code in callback' })
            } else if (stateParam !== this.state) {
              cb({ success: false, error: 'OAuth state mismatch (possible CSRF)' })
            } else {
              this.exchangeCodeForToken(code, provider, cb)
            }
          }
        } else {
          res.writeHead(404)
          res.end()
        }
      })

      this.server.on('error', () => resolve(null))
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address()
        if (addr && typeof addr === 'object') {
          this.port = addr.port
          resolve(`http://localhost:${this.port}/callback`)
        } else {
          resolve(null)
        }
      })
    })
  }

  private async exchangeCodeForToken(
    code: string,
    provider: AuthProviderInfo,
    callback: (result: OAuthResult) => void,
  ): Promise<void> {
    const tokenUrl = provider.oauthTokenUrl
    if (!tokenUrl) {
      callback({ success: false, error: `Provider "${provider.label}" has no oauthTokenUrl configured` })
      return
    }
    try {
      const response = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          redirect_uri: `http://localhost:${this.port}/callback`,
          // OpenRouter also accepts the client_id back as part of the body.
          // Other providers that don't need it simply ignore unknown fields.
          client_id: provider.oauthClientId ?? 'antigravity',
        }),
      })
      if (!response.ok) {
        const text = await response.text()
        callback({ success: false, error: `Token exchange failed (${response.status}): ${text.slice(0, 200)}` })
        return
      }
      const data = await response.json() as { access_token?: string; token?: string; error?: string }
      const accessToken = data.access_token ?? data.token
      if (accessToken) {
        callback({ success: true, accessToken })
      } else {
        callback({ success: false, error: data.error ?? 'No access token in response' })
      }
    } catch (err: any) {
      callback({ success: false, error: err?.message ?? 'Token exchange request failed' })
    }
  }

  private stopCallbackServer(): void {
    if (this.server) {
      try { this.server.close() } catch { /* ignore */ }
      this.server = null
    }
  }
}
