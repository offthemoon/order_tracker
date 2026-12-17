// Task runner: loads each task's link in a hidden browser.
// One headless Chromium (the user's installed Edge or Chrome) is shared; every task gets
// its own isolated context (separate cookies/storage) and its own proxy. No Electron imports here, so it can
// be tested on its own.

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import type { RunUpdate } from '../shared/tasks'
export type { RunPhase, RunUpdate } from '../shared/tasks'

export interface StartJob {
  taskId: string
  url: string
  /** This task's own proxy (null/absent = connect directly). */
  proxy?: RunnerProxy | null
}

const cleanProxy = (p?: RunnerProxy | null): RunnerProxy | null =>
  p?.server ? { server: p.server, username: p.username || undefined, password: p.password || undefined } : null

export interface RunnerOptions {
  /** How many tabs may be loading at the same time. Open tabs don't count. */
  maxConcurrentLoads: number
  /** Hard cap on tabs open or loading at once. */
  maxOpen: number
  /** Skip images, video and fonts to save memory and bandwidth. */
  blockHeavyAssets: boolean
  timeoutMs: number
  /** Browsers to try, in order. 'msedge' is always present on Windows. */
  channels: string[]
  /** Use this browser binary instead (tests, or a custom install). */
  executablePath?: string
  /** Element whose text is shown in the task's row, read without showing the page. */
  watchSelector: string
  /** How often that text is read again while the task is open. */
  watchIntervalMs: number
}

export const DEFAULT_RUNNER_OPTIONS: RunnerOptions = {
  maxConcurrentLoads: 6,
  maxOpen: 100,
  blockHeavyAssets: true,
  timeoutMs: 45_000,
  channels: ['msedge', 'chrome'],
  watchSelector: '#headertext',
  watchIntervalMs: 30_000
}

/**
 * Text of the watched element, whitespace collapsed. null = not on the page;
 * undefined = couldn't read it right now (e.g. mid-navigation), so keep the last value.
 * Reads the live page: no reload, so a queue or waiting-room page keeps its place.
 */
export async function readWatchedText(page: Page, selector: string): Promise<string | null | undefined> {
  try {
    const el = page.locator(selector).first()
    if (!(await el.count())) return null
    const text = await el.evaluate(n => (n as HTMLElement).innerText || n.textContent || '', undefined, { timeout: 2000 })
    return text.replace(/\s+/g, ' ').trim().slice(0, 300)
  } catch {
    return undefined
  }
}

/** Proxy for the hidden browser (Playwright's built-in proxy support). */
export interface RunnerProxy {
  server: string
  username?: string
  password?: string
}

interface Slot {
  context: BrowserContext
  page: Page
  /** The proxy this task loaded through, so Show can use the same one. */
  proxy: RunnerProxy | null
}

const HEAVY = new Set(['image', 'media', 'font'])

/** First line of a Playwright error, with plain words for common proxy failures. */
export function friendlyError(message: string, viaProxy: boolean): string {
  const first = message.split('\n')[0]
  if (!viaProxy) return first
  if (/ERR_PROXY_CONNECTION_FAILED|ERR_SOCKS_CONNECTION_FAILED/.test(first)) return 'Couldn\'t reach the proxy. Check its address and port.'
  if (/ERR_PROXY_AUTH|ERR_TUNNEL_CONNECTION_FAILED|ERR_HTTP_RESPONSE_CODE_FAILURE|407/.test(first)) return 'The proxy refused the connection (wrong username/password, or it blocked this site).'
  if (/ERR_NAME_NOT_RESOLVED/.test(first)) return 'The proxy or site address couldn\'t be found.'
  return first
}

export function validLink(raw: string): string | null {
  try {
    const u = new URL(raw.trim())
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null
  } catch {
    return null
  }
}

export class TaskRunner {
  private opts: RunnerOptions
  private browser: Browser | null = null
  private launching: Promise<Browser> | null = null
  private queue: StartJob[] = []
  private loading = new Set<string>()
  private open = new Map<string, Slot>()
  /** Bumped when a task is stopped, so a load that finishes afterwards is thrown away. */
  private gen = new Map<string, number>()
  /** Re-read timers for open tasks' watched text, and the last text sent for each. */
  private watchers = new Map<string, ReturnType<typeof setInterval>>()
  private watched = new Map<string, string | null>()

  constructor(private onUpdate: (u: RunUpdate) => void, opts: Partial<RunnerOptions> = {}) {
    this.opts = { ...DEFAULT_RUNNER_OPTIONS, ...opts }
  }

  private emit(u: Omit<RunUpdate, 'at'>): void {
    this.onUpdate({ ...u, at: new Date().toISOString() })
  }

  /** Report a task that can't start (e.g. no usable proxy) without touching one that is running. */
  fail(taskId: string, error: string): void {
    if (!this.isActive(taskId)) this.emit({ taskId, phase: 'error', error })
  }

  /** Tasks queued, loading or open. */
  get active(): number {
    return this.queue.length + this.loading.size + this.open.size
  }

  isActive(taskId: string): boolean {
    return this.open.has(taskId) || this.loading.has(taskId) || this.queue.some(j => j.taskId === taskId)
  }

  start(jobs: StartJob[]): void {
    for (const job of jobs) {
      if (this.isActive(job.taskId)) continue
      const url = validLink(job.url)
      if (!url) {
        this.emit({ taskId: job.taskId, phase: 'error', error: 'No valid link. Add an http(s) link to this task.' })
        continue
      }
      if (this.active >= this.opts.maxOpen) {
        this.emit({ taskId: job.taskId, phase: 'error', error: `Limit reached: ${this.opts.maxOpen} tabs open at once. Stop some first.` })
        continue
      }
      this.queue.push({ taskId: job.taskId, url, proxy: cleanProxy(job.proxy) })
      this.emit({ taskId: job.taskId, phase: 'queued' })
    }
    this.pump()
  }

  async stop(taskIds: string[]): Promise<void> {
    for (const id of taskIds) {
      this.gen.set(id, (this.gen.get(id) ?? 0) + 1)
      const wasQueued = this.queue.some(j => j.taskId === id)
      this.queue = this.queue.filter(j => j.taskId !== id)
      const slot = this.open.get(id)
      this.open.delete(id)
      this.loading.delete(id)
      this.unwatch(id)
      if (slot) await slot.context.close().catch(() => {})
      if (slot || wasQueued) this.emit({ taskId: id, phase: 'stopped' })
    }
    this.pump()
    await this.closeIfIdle()
  }

  async shutdown(): Promise<void> {
    this.queue = []
    const ids = [...this.open.keys(), ...this.loading]
    for (const id of ids) this.gen.set(id, (this.gen.get(id) ?? 0) + 1)
    for (const id of [...this.watchers.keys()]) this.unwatch(id)
    this.open.clear()
    this.loading.clear()
    await this.browser?.close().catch(() => {})
    this.browser = null
  }

  /** Cookies and current URL of an open task, for showing it in a visible window. */
  async snapshot(taskId: string): Promise<{ url: string; cookies: Awaited<ReturnType<BrowserContext['cookies']>>; proxy: RunnerProxy | null } | null> {
    const slot = this.open.get(taskId)
    if (!slot) return null
    return { url: slot.page.url(), cookies: await slot.context.cookies(), proxy: slot.proxy }
  }

  private pump(): void {
    while (this.loading.size < this.opts.maxConcurrentLoads && this.queue.length) {
      const job = this.queue.shift()!
      this.loading.add(job.taskId)
      void this.load(job)
    }
  }

  private async getBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser
    if (this.launching) return this.launching
    this.launching = (async () => {
      const tries: Array<() => Promise<Browser>> = this.opts.executablePath
        ? [() => chromium.launch({ headless: true, executablePath: this.opts.executablePath })]
        : this.opts.channels.map(channel => () => chromium.launch({ headless: true, channel }))
      let last: unknown
      for (const t of tries) {
        try {
          const b = await t()
          b.on('disconnected', () => this.onBrowserGone(b))
          this.browser = b
          return b
        } catch (e) {
          last = e
        }
      }
      throw new Error(`Couldn't start a browser. Install Microsoft Edge or Google Chrome. (${(last as Error)?.message?.split('\n')[0] ?? 'unknown error'})`)
    })()
    try {
      return await this.launching
    } finally {
      this.launching = null
    }
  }

  private onBrowserGone(b: Browser): void {
    if (this.browser !== b) return
    this.browser = null
    for (const id of this.open.keys()) {
      this.unwatch(id)
      this.emit({ taskId: id, phase: 'error', error: 'The hidden browser closed.' })
    }
    this.open.clear()
  }

  private async load(job: StartJob): Promise<void> {
    const myGen = this.gen.get(job.taskId) ?? 0
    const current = () => (this.gen.get(job.taskId) ?? 0) === myGen
    let context: BrowserContext | null = null
    const proxy = job.proxy ?? null
    const via = proxy ? { proxy: proxy.server.replace(/^\w+:\/\//, '') } : {}
    try {
      this.emit({ taskId: job.taskId, phase: 'loading', url: job.url, ...via })
      const browser = await this.getBrowser()
      context = await browser.newContext(proxy ? { proxy: { ...proxy } } : {})
      if (this.opts.blockHeavyAssets) {
        await context.route('**/*', route =>
          HEAVY.has(route.request().resourceType()) ? route.abort() : route.continue())
      }
      const page = await context.newPage()
      const resp = await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: this.opts.timeoutMs })
      if (!current()) { await context.close().catch(() => {}); return }
      this.open.set(job.taskId, { context, page, proxy })
      const info = async () => ({ title: await page.title().catch(() => ''), url: page.url(), ...via })
      const first = await readWatchedText(page, this.opts.watchSelector)
      this.watched.set(job.taskId, first ?? null)
      this.emit({ taskId: job.taskId, phase: 'open', httpStatus: resp?.status(), ...(await info()), headerText: first ?? null })
      this.watch(job.taskId, page)
      // Keep the row current if the page navigates or finishes loading later.
      page.on('load', async () => {
        if (this.open.get(job.taskId)?.page !== page) return
        this.emit({ taskId: job.taskId, phase: 'open', ...(await info()) })
        void this.check(job.taskId, page)
      })
      page.on('crash', () => {
        if (this.open.get(job.taskId)?.page !== page) return
        this.unwatch(job.taskId)
        this.open.delete(job.taskId)
        this.emit({ taskId: job.taskId, phase: 'error', error: 'The page crashed.' })
      })
    } catch (e) {
      await context?.close().catch(() => {})
      if (current()) this.emit({ taskId: job.taskId, phase: 'error', error: friendlyError((e as Error).message, !!proxy), ...via })
    } finally {
      this.loading.delete(job.taskId)
      this.pump()
      await this.closeIfIdle()
    }
  }

  /** Re-read the watched text every watchIntervalMs while the task stays open. */
  private watch(taskId: string, page: Page): void {
    this.unwatch(taskId)
    this.watchers.set(taskId, setInterval(() => void this.check(taskId, page), this.opts.watchIntervalMs))
  }

  private unwatch(taskId: string): void {
    const t = this.watchers.get(taskId)
    if (t) clearInterval(t)
    this.watchers.delete(taskId)
    this.watched.delete(taskId)
  }

  /** Read the watched text now; tell the UI only when it changed. */
  private async check(taskId: string, page: Page): Promise<void> {
    if (this.open.get(taskId)?.page !== page) return this.unwatch(taskId)
    const text = await readWatchedText(page, this.opts.watchSelector)
    if (text === undefined || this.open.get(taskId)?.page !== page) return
    if (this.watched.get(taskId) === text) return
    this.watched.set(taskId, text)
    this.emit({ taskId, phase: 'open', headerText: text })
  }

  /** Free the browser's memory when nothing is running. */
  private async closeIfIdle(): Promise<void> {
    if (this.active === 0 && this.browser) {
      const b = this.browser
      this.browser = null
      await b.close().catch(() => {})
    }
  }
}
