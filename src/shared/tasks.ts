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
export type TaskFields = Pick<Task, 'store' | 'product' | 'url' | 'size' | 'quantity' | 'account'>

/** Stores a task can target, shown as a list when creating or editing tasks. Add entries here. */
export const TASK_STORES: string[] = ['Store 1 Test']

/** Options for a task's store list: the known stores, plus the task's own value if it isn't one (older tasks). */
export const storeOptions = (current?: string) =>
  current !== undefined && !TASK_STORES.includes(current) ? [current, ...TASK_STORES] : TASK_STORES

export const EMPTY_FIELDS: TaskFields = { store: TASK_STORES[0], product: '', url: '', size: '', quantity: 1, account: '' }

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
  at: string
}

/** What a task's saved status becomes for each live phase. */
export const PHASE_STATUS: Record<RunPhase, TaskStatus> = {
  queued: 'running', loading: 'running', open: 'running', error: 'failed', stopped: 'idle'
}
