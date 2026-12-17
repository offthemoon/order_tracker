// Task groups: bot-style task lists. Pure logic, shared by main (storage) and renderer (UI).

export const MAX_TASKS_PER_GROUP = 100

export type TaskStatus = 'idle' | 'running' | 'success' | 'failed'
export const TASK_STATUSES: TaskStatus[] = ['idle', 'running', 'success', 'failed']

export interface Task {
  id: string
  store: string
  /** Product name or SKU. */
  product: string
  /** Page the task opens in the hidden browser. */
  url: string
  size: string
  quantity: number
  /** Account email the task uses. */
  account: string
  /** The saved proxy list (Proxies section) this task takes its own proxy from. '' = none chosen yet. */
  proxyListId: string
  status: TaskStatus
  createdAt: string
}

/** The kinds of task group a user can pick from when creating one. Add entries here. */
export interface TaskGroupType {
  id: string
  label: string
}
export const TASK_GROUP_TYPES: TaskGroupType[] = [
  { id: 'dummy', label: 'Dummy Name' }
]
export const groupTypeLabel = (id: string | undefined) => (id ? TASK_GROUP_TYPES.find(t => t.id === id)?.label ?? id : '')

export interface TaskGroup {
  id: string
  name: string
  /** A TASK_GROUP_TYPES id. */
  type: string
  createdAt: string
  tasks: Task[]
}

/** The fields a user fills in when creating tasks. */
export type TaskFields = Pick<Task, 'store' | 'product' | 'url' | 'size' | 'quantity' | 'account' | 'proxyListId'>

/** Stores a task can target, shown as a list when creating or editing tasks. Add entries here. */
export const TASK_STORES: string[] = ['Store 1 Test']

/** Options for a task's store list: the known stores, plus the task's own value if it isn't one (older tasks). */
export const storeOptions = (current?: string) =>
  current !== undefined && !TASK_STORES.includes(current) ? [current, ...TASK_STORES] : TASK_STORES

export const EMPTY_FIELDS: TaskFields = { store: TASK_STORES[0], product: '', url: '', size: '', quantity: 1, account: '', proxyListId: '' }

export const newId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '')
const qty = (v: unknown) => {
  const n = Math.round(Number(v))
  return Number.isFinite(n) ? Math.min(99, Math.max(1, n)) : 1
}

export function makeTask(fields: Partial<TaskFields> = {}, now = new Date()): Task {
  return {
    id: newId(),
    store: fields.store === undefined ? TASK_STORES[0] : str(fields.store),
    product: str(fields.product, 500),
    url: str(fields.url, 2000).trim(),
    size: str(fields.size, 40),
    quantity: qty(fields.quantity ?? 1),
    account: str(fields.account),
    proxyListId: str(fields.proxyListId, 40),
    status: 'idle',
    createdAt: now.toISOString()
  }
}

export function makeGroup(name: string, type: string = TASK_GROUP_TYPES[0].id, now = new Date()): TaskGroup {
  return { id: newId(), name: name.trim().slice(0, 80) || 'Untitled group', type, createdAt: now.toISOString(), tasks: [] }
}

/** How many more tasks a group can take. */
export const roomLeft = (g: TaskGroup) => Math.max(0, MAX_TASKS_PER_GROUP - g.tasks.length)

/**
 * Add `count` tasks with the same fields, never past the cap.
 * Returns the new group and how many were actually added.
 */
export function addTasks(g: TaskGroup, fields: Partial<TaskFields>, count: number): { group: TaskGroup; added: number } {
  const want = Math.max(0, Math.floor(count))
  const added = Math.min(want, roomLeft(g))
  const now = new Date()
  const tasks = [...g.tasks, ...Array.from({ length: added }, () => makeTask(fields, now))]
  return { group: { ...g, tasks }, added }
}

/** Duplicate the given tasks (placed right after the originals' block), within the cap. */
export function duplicateTasks(g: TaskGroup, ids: string[]): { group: TaskGroup; added: number } {
  const src = g.tasks.filter(t => ids.includes(t.id))
  const added = Math.min(src.length, roomLeft(g))
  const now = new Date()
  const copies = src.slice(0, added).map(t => ({ ...t, id: newId(), status: 'idle' as const, createdAt: now.toISOString() }))
  return { group: { ...g, tasks: [...g.tasks, ...copies] }, added }
}

/** Clean data coming from disk or the renderer: right types, 100-task cap, unique ids. */
export function sanitizeGroups(raw: unknown): TaskGroup[] {
  if (!Array.isArray(raw)) return []
  const groupIds = new Set<string>()
  const out: TaskGroup[] = []
  for (const g of raw) {
    if (!g || typeof g !== 'object') continue
    const x = g as Partial<TaskGroup>
    let id = typeof x.id === 'string' && x.id ? x.id : newId()
    if (groupIds.has(id)) id = newId()
    groupIds.add(id)
    const taskIds = new Set<string>()
    const tasks: Task[] = []
    for (const t of Array.isArray(x.tasks) ? x.tasks : []) {
      if (tasks.length >= MAX_TASKS_PER_GROUP) break
      if (!t || typeof t !== 'object') continue
      const y = t as Partial<Task>
      let tid = typeof y.id === 'string' && y.id ? y.id : newId()
      if (taskIds.has(tid)) tid = newId()
      taskIds.add(tid)
      tasks.push({
        id: tid,
        store: str(y.store),
        product: str(y.product, 500),
        url: str(y.url, 2000).trim(),
        size: str(y.size, 40),
        quantity: qty(y.quantity),
        account: str(y.account),
        proxyListId: str(y.proxyListId, 40),
        status: TASK_STATUSES.includes(y.status as TaskStatus) ? (y.status as TaskStatus) : 'idle',
        createdAt: typeof y.createdAt === 'string' ? y.createdAt : new Date().toISOString()
      })
    }
    out.push({
      id,
      name: str(x.name, 80).trim() || 'Untitled group',
      // Groups saved before types existed get the first type.
      type: str(x.type, 40) || TASK_GROUP_TYPES[0].id,
      createdAt: typeof x.createdAt === 'string' ? x.createdAt : new Date().toISOString(),
      tasks
    })
  }
  return out
}

// ---- Live run state (hidden browser) ----

export type RunPhase = 'queued' | 'loading' | 'open' | 'error' | 'stopped'

export interface RunUpdate {
  taskId: string
  phase: RunPhase
  /** Page title once loaded. */
  title?: string
  /** URL after redirects. */
  url?: string
  /** HTTP status of the main document. */
  httpStatus?: number
  error?: string
  /** The proxy this task connects through (host:port), if any. */
  proxy?: string
  /** Text of the page's <h1 id="headertext">, re-read every 30s. null = not on the page. */
  headerText?: string | null
  at: string
}

/** What a task's saved status becomes for each live phase. */
export const PHASE_STATUS: Record<RunPhase, TaskStatus> = {
  queued: 'running', loading: 'running', open: 'running', error: 'failed', stopped: 'idle'
}

// ---- Proxies (saved lists; each task picks a list and gets its own proxy from it, see proxyRanks) ----

/** What the renderer sees of one proxy. The password never leaves the main process. */
export interface ProxyPublic {
  id: string
  /** Empty = no proxy. Normalized, e.g. http://host:8080 */
  server: string
  username: string
  hasPassword: boolean
}

/** A saved proxy list from the Proxies section, as the renderer sees it. */
export interface ProxyListPublic {
  id: string
  name: string
  createdAt: string
  proxies: ProxyPublic[]
}

export const MAX_PROXY_LISTS = 100

/** Renderer → main when starting a task. `rank` comes from proxyRanks and picks the task's own proxy. */
export interface StartTaskJob {
  taskId: string
  url: string
  proxyListId: string
  rank: number
}

/** Changes to the saved proxy lists, sent renderer → main (passwords only travel this way). */
export type ProxyListAction =
  | { kind: 'create'; name: string }
  | { kind: 'rename'; listId: string; name: string }
  | { kind: 'delete'; listId: string }
  /** Paste: one proxy per line, appended; duplicates of saved ones are skipped. */
  | { kind: 'add'; listId: string; text: string }
  | { kind: 'remove'; listId: string; proxyIds: string[] }

/**
 * Which proxy of its list each task uses: the 1st task in the group on list X gets
 * proxy 1 of X, the 2nd gets proxy 2, … (wrapping when the list is shorter).
 * Returns each task's position among the group's tasks on the same list.
 */
export function proxyRanks(g: Pick<TaskGroup, 'tasks'>): Map<string, number> {
  const seen = new Map<string, number>()
  const out = new Map<string, number>()
  for (const t of g.tasks) {
    if (!t.proxyListId) continue
    const n = seen.get(t.proxyListId) ?? 0
    out.set(t.id, n)
    seen.set(t.proxyListId, n + 1)
  }
  return out
}

const PROXY_SCHEMES = ['http:', 'https:', 'socks4:', 'socks5:']

/**
 * Checks and normalizes a proxy address. Accepts "host:port" (taken as http) or
 * "scheme://host:port". Returns the normalized server or an error message.
 * Credentials go in the username/password fields, not in the address.
 */
export function parseProxyServer(raw: string): { server: string } | { error: string } {
  const text = raw.trim()
  if (!text) return { server: '' }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`
  // Give a specific hint when the part after the host isn't a port number.
  const afterHost = /^[a-z][a-z0-9+.-]*:\/\/(?:\[[^\]]*\]|[^/:?#]*)(:[^/?#]*)?/i.exec(withScheme)?.[1]
  if (afterHost && !/^:\d+$/.test(afterHost)) {
    return { error: afterHost.slice(1).includes(':')
      ? 'That looks like host:port:username:password. Paste it again and the fields fill in, or split it yourself.'
      : 'The part after the colon must be the port number, e.g. host:8080. Usernames and passwords go in their own fields.' }
  }
  let u: URL
  try { u = new URL(withScheme) } catch { return { error: 'Enter the proxy as host:port or http://host:port.' } }
  if (!PROXY_SCHEMES.includes(u.protocol)) return { error: 'Proxy must start with http://, https://, socks4:// or socks5://.' }
  if (u.username || u.password) return { error: 'Put the username and password in their own fields, not in the address.' }
  if (!u.hostname) return { error: 'The proxy address needs a host.' }
  // URL drops a port that matches the scheme's default (http :80), so read it from the text.
  const port = /^[a-z][a-z0-9+.-]*:\/\/(?:\[[^\]]*\]|[^/:?#]*):(\d+)/i.exec(withScheme)?.[1]
  if (!port || Number(port) < 1 || Number(port) > 65535) return { error: 'The proxy address needs a port, e.g. host:8080.' }
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) return { error: 'The proxy address should be just host:port.' }
  return { server: `${u.protocol}//${u.hostname}:${Number(port)}` }
}

/** Chromium can't send a username/password to SOCKS proxies. */
export function proxyAuthProblem(server: string, username: string): string | null {
  return server.startsWith('socks') && username.trim() ? 'SOCKS proxies with a username and password are not supported by the browser. Use an HTTP proxy, or one without login.' : null
}

/**
 * Many proxy providers hand out "host:port:username:password". Splits that into the
 * three fields. Returns null for anything else. (Passwords may contain ':'.)
 */
export function splitProxyLine(raw: string): { server: string; username: string; password: string } | null {
  const m = /^((?:[a-z][a-z0-9+.-]*:\/\/)?[^\s:/@]+):(\d{1,5}):([^\s:]+):(\S+)$/i.exec(raw.trim())
  if (!m) return null
  const parsed = parseProxyServer(`${m[1]}:${m[2]}`)
  return 'error' in parsed ? null : { server: parsed.server, username: m[3], password: m[4] }
}

// ---- Proxy list (one proxy per task) ----

export interface ProxyEntry {
  server: string
  username: string
  password: string
}

export const MAX_PROXIES = 1000

/** One line of the proxy list: "host:port", "host:port:username:password", or with a scheme. */
export function parseProxyLine(raw: string): ProxyEntry | { error: string } {
  const sp = splitProxyLine(raw)
  const entry = sp ?? (() => {
    const parsed = parseProxyServer(raw)
    return 'error' in parsed ? parsed : { server: parsed.server, username: '', password: '' }
  })()
  if ('error' in entry) return entry
  const problem = proxyAuthProblem(entry.server, entry.username)
  return problem ? { error: problem } : entry
}

/**
 * The whole list, one proxy per line. Blank lines and lines starting with # are skipped,
 * exact duplicates are dropped. Errors name the line.
 */
export function parseProxyList(text: string): { proxies: ProxyEntry[] } | { error: string } {
  const proxies: ProxyEntry[] = []
  const seen = new Set<string>()
  const lines = text.split(/\r?\n/)
  for (const [i, line] of lines.entries()) {
    const raw = line.trim()
    if (!raw || raw.startsWith('#')) continue
    const p = parseProxyLine(raw)
    if ('error' in p) return { error: `Line ${i + 1} (${raw.length > 40 ? raw.slice(0, 40) + '…' : raw}): ${p.error}` }
    const key = `${p.server}|${p.username}|${p.password}`
    if (seen.has(key)) continue
    seen.add(key)
    proxies.push(p)
    if (proxies.length > MAX_PROXIES) return { error: `At most ${MAX_PROXIES} proxies.` }
  }
  return { proxies }
}

/**
 * The proxy for the task at `index` in its group: task 1 gets proxy 1, task 2 proxy 2, …
 * With fewer proxies than tasks the list wraps around. Null = connect directly.
 */
export function proxyForIndex<T>(proxies: T[], index: number): T | null {
  return proxies.length && index >= 0 ? proxies[index % proxies.length] : null
}
