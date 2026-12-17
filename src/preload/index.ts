import { contextBridge, ipcRenderer } from 'electron'
import type { Api, SyncProgress } from '../shared/types'
import type { RunUpdate } from '../shared/tasks'

const api: Api = {
  getAccounts: () => ipcRenderer.invoke('accounts:get'),
  saveAccount: a => ipcRenderer.invoke('accounts:save', a),
  deleteAccount: id => ipcRenderer.invoke('accounts:delete', id),
  testConnection: s => ipcRenderer.invoke('imap:test', s),
  sync: () => ipcRenderer.invoke('orders:sync'),
  getOrders: () => ipcRenderer.invoke('orders:get'),
  getTaskGroups: () => ipcRenderer.invoke('tasks:get'),
  saveTaskGroups: groups => ipcRenderer.invoke('tasks:save', groups),
  startTasks: jobs => ipcRenderer.invoke('tasks:start', jobs),
  getProxyLists: () => ipcRenderer.invoke('proxyLists:get'),
  proxyListAction: a => ipcRenderer.invoke('proxyLists:action', a),
  stopTasks: ids => ipcRenderer.invoke('tasks:stop', ids),
  showTask: (id, label) => ipcRenderer.invoke('tasks:show', id, label),
  onTaskWindow: cb => {
    const h = (_e: unknown, s: { taskId: string; visible: boolean }) => cb(s)
    ipcRenderer.on('tasks:window', h)
    return () => ipcRenderer.removeListener('tasks:window', h)
  },
  onTaskUpdate: cb => {
    const h = (_e: unknown, u: RunUpdate) => cb(u)
    ipcRenderer.on('tasks:update', h)
    return () => ipcRenderer.removeListener('tasks:update', h)
  },
  setOrderStatus: (id, status) => ipcRenderer.invoke('orders:setStatus', id, status),
  setOrderStatuses: (ids, status) => ipcRenderer.invoke('orders:setStatuses', ids, status),
  deleteOrder: id => ipcRenderer.invoke('orders:delete', id),
  deleteOrders: ids => ipcRenderer.invoke('orders:deleteMany', ids),
  clearOrders: () => ipcRenderer.invoke('orders:clear'),
  diagnose: term => ipcRenderer.invoke('diagnose', term),
  getStoreNotice: () => ipcRenderer.invoke('store:notice'),
  openDataFolder: () => ipcRenderer.invoke('store:openFolder'),
  addFolder: (id, folder) => ipcRenderer.invoke('accounts:addFolder', id, folder),
  copyImage: rect => ipcRenderer.invoke('clipboard:copyImage', rect),
  onSyncProgress: cb => {
    const h = (_e: unknown, p: SyncProgress) => cb(p)
    ipcRenderer.on('sync:progress', h)
    return () => ipcRenderer.removeListener('sync:progress', h)
  }
}

contextBridge.exposeInMainWorld('api', api)
