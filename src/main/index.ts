import { app, BrowserWindow, clipboard, ipcMain, shell } from 'electron'
import { join } from 'path'
import type { ImapAccount, OrderStatus } from '../shared/types'
import * as store from './store'
import { diagnose, syncAll, testConnection } from './imap'
import { removeAccount, setStatuses } from './parser'
import { TaskRunner, type StartJob } from './runner'
import { PHASE_STATUS, proxyForIndex, type ProxyListAction, type RunUpdate, type StartTaskJob } from '../shared/tasks'

// saved passwords don't change. What people see comes from productName.
app.setName('order-tracker')

// The app loads only local files, so Chromium's HTTP disk cache is pointless; turning it
// off also stops the "Failing CreateMapBlock / Failed to save user data" noise on Windows.
app.commandLine.appendSwitch('disable-http-cache')

// Only one copy may run: two copies share the same data folder and clash over it.
// Launching again just brings the open window to the front.
if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}
app.on('second-instance', () => {
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.focus()
})

// App icon for the window (Windows/Linux) and the Dock (macOS). Path works from out/main.
const ICON = join(__dirname, '../../resources/icon.png')

let win: BrowserWindow | null = null
let syncing = false

function createWindow(): void {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: 'Summit Order Tracking',
    backgroundColor: '#0f1115',
    icon: ICON,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  // Hidden task windows still count as open windows, so quit when the main window closes.
  win.on('closed', () => {
    win = null
    if (process.platform !== 'darwin') app.quit()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.env['ELECTRON_RENDERER_URL']) win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  else win.loadFile(join(__dirname, '../renderer/index.html'))
}

ipcMain.handle('accounts:get', () => store.getPublicAccounts())
ipcMain.handle('accounts:save', (_e, a: ImapAccount) => store.saveAccount(a))
ipcMain.handle('accounts:delete', async (_e, id: string) => {
  if (syncing) throw new Error('Wait for the sync to finish.')
  const accounts = await store.deleteAccount(id)
  const orders = removeAccount(await store.getOrders(), id)
  await store.setOrders(orders)
  return { accounts, orders }
})
ipcMain.handle('imap:test', async (_e, a: ImapAccount) => {
  // Blank password in the form means "use the saved one".
  const saved = a.id ? await store.getFullAccount(a.id) : null
  return testConnection({ ...a, password: a.password || saved?.password })
})
ipcMain.handle('orders:sync', async () => {
  if (syncing) return { scanned: 0, matched: 0, orders: 0, accounts: [], error: 'A sync is already running.' }
  syncing = true
  try {
    return await syncAll(p => win?.webContents.send('sync:progress', p))
  } finally {
    syncing = false
  }
})
ipcMain.handle('orders:get', () => store.getOrders())
ipcMain.handle('tasks:get', () => store.getTaskGroups())
ipcMain.handle('tasks:save', (_e, groups: unknown) => store.setTaskGroups(groups))
ipcMain.handle('store:notice', () => store.takeNotice())
ipcMain.handle('store:openFolder', () => shell.openPath(store.dataFolder()))
ipcMain.handle('diagnose', (_e, term: string) => diagnose(term))
ipcMain.handle('accounts:addFolder', (_e, id: string, folder: string) => store.addFolder(id, folder))
ipcMain.handle('orders:setStatus', async (_e, id: string, status: OrderStatus) => {
  const orders = (await store.getOrders()).map(o => (o.id === id ? { ...o, status, manual: true } : o))
  await store.setOrders(orders)
  return orders
})
ipcMain.handle('orders:setStatuses', async (_e, ids: string[], status: OrderStatus | 'auto') => {
  const orders = setStatuses(await store.getOrders(), ids, status)
  await store.setOrders(orders)
  return orders
})
ipcMain.handle('orders:deleteMany', async (_e, ids: string[]) => {
  const drop = new Set(ids)
  const orders = (await store.getOrders()).filter(o => !drop.has(o.id))
  await store.setOrders(orders)
  return orders
})
ipcMain.handle('orders:delete', async (_e, id: string) => {
  const orders = (await store.getOrders()).filter(o => o.id !== id)
  await store.setOrders(orders)
  return orders
})
ipcMain.handle('clipboard:copyImage', async (_e, r: { x: number; y: number; width: number; height: number }) => {
  if (!win) throw new Error('No window.')
  if (![r?.x, r?.y, r?.width, r?.height].every(Number.isFinite) || r.width <= 0 || r.height <= 0) throw new Error('Bad area.')
  // The renderer measures in CSS pixels; capturePage wants window pixels, which differ when zoomed.
  const z = win.webContents.getZoomFactor()
  const image = await win.webContents.capturePage({
    x: Math.round(r.x * z), y: Math.round(r.y * z), width: Math.round(r.width * z), height: Math.round(r.height * z)
  })
  clipboard.writeImage(image)
})
// ---- Hidden browser for tasks ----
const runner = new TaskRunner((u: RunUpdate) => {
  win?.webContents.send('tasks:update', u)
  void store.setTaskStatus(u.taskId, PHASE_STATUS[u.phase]).catch(() => {})
}, { executablePath: process.env.SUMMIT_BROWSER_PATH || undefined })
const taskWindows = new Map<string, BrowserWindow>()
ipcMain.handle('proxyLists:get', () => store.getProxyLists())
// Changes apply to tasks started afterwards; open tasks keep their proxy until stopped.
ipcMain.handle('proxyLists:action', (_e, a: ProxyListAction) => store.proxyListAction(a))
let quitting = false

/** Stop = really close the task's window and wipe its session. */
async function destroyTaskWindow(taskId: string): Promise<void> {
  const w = taskWindows.get(taskId)
  taskWindows.delete(taskId)
  if (w && !w.isDestroyed()) {
    const ses = w.webContents.session
    w.destroy()
    await ses.clearStorageData().catch(() => {})
  }
}

ipcMain.handle('tasks:start', async (_e, jobs: StartTaskJob[]) => {
  if (!Array.isArray(jobs)) return
  // Each task uses its chosen proxy list and gets its own proxy from it: `rank` is its
  // position among the group's tasks on that list (see proxyRanks). The renderer sends
  // it because its task list can be newer than the saved one.
  const lists = new Map<string, Awaited<ReturnType<typeof store.getProxyListFull>>>()
  const ready: StartJob[] = []
  for (const j of jobs.slice(0, 500)) {
    if (!j || typeof j.taskId !== 'string' || typeof j.url !== 'string') continue
    const listId = typeof j.proxyListId === 'string' ? j.proxyListId : ''
    if (!listId) { runner.fail(j.taskId, 'No proxy list chosen. Edit the task to pick one.'); continue }
    if (!lists.has(listId)) lists.set(listId, await store.getProxyListFull(listId).catch(() => null))
    const proxies = lists.get(listId)
    if (!proxies) { runner.fail(j.taskId, 'Its proxy list was deleted. Edit the task to pick another.'); continue }
    const proxy = proxyForIndex(proxies, Number.isInteger(j.rank) ? j.rank : 0)
    if (!proxy) { runner.fail(j.taskId, 'Its proxy list is empty. Add proxies in the Proxies section.'); continue }
    ready.push({ taskId: j.taskId, url: j.url, proxy })
  }
  runner.start(ready)
})
ipcMain.handle('tasks:stop', async (_e, ids: string[]) => {
  if (!Array.isArray(ids)) return
  for (const id of ids) await destroyTaskWindow(id)
  await runner.stop(ids.filter(i => typeof i === 'string'))
})
const sendWindowState = (taskId: string, visible: boolean) =>
  win?.webContents.send('tasks:window', { taskId, visible })

// Eye button: opens the task's page in a visible window that carries over its cookies.
// Pressing it again while the window is on screen hides it (state kept).
ipcMain.handle('tasks:show', async (_e, taskId: string, label?: string) => {
  const existing = taskWindows.get(taskId)
  if (existing && !existing.isDestroyed()) {
    if (existing.isVisible() && !existing.isMinimized()) {
      existing.hide()
      return false
    }
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return true
  }
  const snap = await runner.snapshot(taskId)
  if (!snap) throw new Error('This task isn\'t open. Start it first.')
  const partition = `task-${taskId}`
  const { session } = await import('electron')
  const ses = session.fromPartition(partition)
  await ses.clearStorageData()
  // Same proxy the hidden tab used, so the visible window is the same connection.
  const proxy = snap.proxy
  await ses.setProxy(proxy ? { proxyRules: proxy.server } : { mode: 'direct' })
  await ses.closeAllConnections().catch(() => {})
  for (const c of snap.cookies) {
    const host = c.domain.replace(/^\./, '')
    await ses.cookies.set({
      url: `${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`,
      name: c.name, value: c.value, path: c.path,
      domain: c.domain.startsWith('.') ? c.domain : undefined,
      secure: c.secure, httpOnly: c.httpOnly,
      expirationDate: c.expires > 0 ? c.expires : undefined,
      sameSite: c.sameSite === 'Strict' ? 'strict' : c.sameSite === 'Lax' ? 'lax' : 'no_restriction'
    }).catch(() => {})
  }
  const w = new BrowserWindow({
    width: 1200, height: 800, title: label || 'Task', icon: ICON, backgroundColor: '#ffffff',
    webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true }
  })
  w.webContents.setWindowOpenHandler(({ url }) => { void w.loadURL(url); return { action: 'deny' } })
  // Answer the proxy's login prompt with the saved username/password. Give up after
  // two tries so a wrong password doesn't loop.
  let proxyLogins = 0
  w.webContents.on('login', (event, _details, authInfo, callback) => {
    if (!authInfo.isProxy || !proxy?.username) return
    event.preventDefault()
    if (++proxyLogins > 2) return callback()
    callback(proxy.username, proxy.password ?? '')
  })
  taskWindows.set(taskId, w)
  // Closing the window only hides it, so the page keeps everything (form input, cart, scroll,
  // where you navigated). Show brings the same window back. Only Stop clears it.
  w.on('close', e => {
    if (quitting) return
    e.preventDefault()
    w.hide()
  })
  w.on('closed', () => {
    if (taskWindows.get(taskId) === w) taskWindows.delete(taskId)
    sendWindowState(taskId, false)
  })
  w.on('hide', () => sendWindowState(taskId, false))
  w.on('minimize', () => sendWindowState(taskId, false))
  w.on('show', () => sendWindowState(taskId, true))
  w.on('restore', () => sendWindowState(taskId, true))
  sendWindowState(taskId, true)
  await w.loadURL(snap.url).catch(() => {})
  return true
})

ipcMain.handle('orders:clear', async () => {
  await store.clearAll()
  return []
})

app.whenReady().then(() => {
  // macOS ignores the window icon; without this the Dock shows the default Electron one.
  if (process.platform === 'darwin') app.dock?.setIcon(ICON)
  void store.resetRunningTasks().catch(() => {}).finally(createWindow)
  app.on('activate', () => {
    if (!win) createWindow()
  })
})
let shutDown = false
app.on('before-quit', e => {
  quitting = true
  if (shutDown) return
  e.preventDefault()
  shutDown = true
  void runner.shutdown().finally(() => app.quit())
})
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
