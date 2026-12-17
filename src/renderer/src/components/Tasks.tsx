import { useEffect, useMemo, useRef, useState } from 'react'
import type { PublicAccount } from '@shared/types'
import {
  EMPTY_FIELDS, MAX_TASKS_PER_GROUP, PHASE_STATUS, proxyForIndex, proxyRanks, TASK_GROUP_TYPES, TASK_STATUSES, addTasks, storeOptions, duplicateTasks, groupTypeLabel, makeGroup, roomLeft,
  type ProxyListPublic, type RunUpdate, type Task, type TaskFields, type TaskGroup, type TaskGroupType, type TaskStatus
} from '@shared/tasks'

export const TASK_STATUS_META: Record<TaskStatus, { label: string; color: string }> = {
  idle: { label: 'Idle', color: '#8a8f98' },
  running: { label: 'Running', color: '#3fb6e8' },
  success: { label: 'Success', color: '#3ecf8e' },
  failed: { label: 'Failed', color: '#ef5b5b' }
}

const SELECTED_KEY = 'order-tracker.taskGroup'

// Live state from the hidden browser. Kept outside the component so it survives
// switching to Orders and back while tasks keep running.
const live = new Map<string, RunUpdate>()
const liveListeners = new Set<(u: RunUpdate) => void>()
window.api.onTaskUpdate?.(u => {
  const prev = live.get(u.taskId)
  // A later 'open' (page navigated) keeps the HTTP status of the first load.
  live.set(u.taskId, u.phase === 'open' && prev?.phase === 'open' ? { ...prev, ...u, httpStatus: u.httpStatus ?? prev.httpStatus } : u)
  liveListeners.forEach(f => f(u))
})
// Which tasks have their window on screen (for the eye button's on state).
const shown = new Set<string>()
window.api.onTaskWindow?.(({ taskId, visible }) => {
  visible ? shown.add(taskId) : shown.delete(taskId)
  liveListeners.forEach(f => f({ taskId, phase: live.get(taskId)?.phase ?? 'open', at: '' }))
})
const isLive = (id: string) => ['queued', 'loading', 'open'].includes(live.get(id)?.phase ?? '')

function validLink(raw: string): boolean {
  try { return /^https?:$/.test(new URL(raw.trim()).protocol) } catch { return false }
}

interface Props {
  accounts: PublicAccount[]
  /** Go to the Proxies section (to create a proxy list). */
  onOpenProxies: () => void
}

export default function Tasks({ accounts, onOpenProxies }: Props) {
  const [groups, setGroups] = useState<TaskGroup[] | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    try { return localStorage.getItem(SELECTED_KEY) } catch { return null }
  })
  const [newGroupName, setNewGroupName] = useState('')
  // Creating a group: closed → pick a type from the list → name it.
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [pickedType, setPickedType] = useState<TaskGroupType | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [showBulk, setShowBulk] = useState(false)
  const [bulk, setBulk] = useState<TaskFields & { count: number }>({ ...EMPTY_FIELDS, count: 10 })
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [notice, setNotice] = useState<string | null>(null)
  const [editing, setEditing] = useState<Task | null>(null)
  const [undo, setUndo] = useState<{ task: Task; index: number; groupId: string } | null>(null)
  const saveTimer = useRef<number | null>(null)
  const pending = useRef<TaskGroup[] | null>(null)
  const [, setTick] = useState(0)
  const [proxyLists, setProxyLists] = useState<ProxyListPublic[]>([])

  useEffect(() => {
    window.api.getTaskGroups().then(setGroups)
    window.api.getProxyLists?.().then(setProxyLists).catch(() => {})
    // The main process saves run statuses; mirror them here so a later save doesn't undo them.
    const onUpdate = (u: RunUpdate) => {
      if (!u.at) { setTick(n => n + 1); return } // window shown/hidden only
      const status = PHASE_STATUS[u.phase]
      const patch = (gs: TaskGroup[]) => gs.map(g => g.tasks.some(t => t.id === u.taskId && t.status !== status)
        ? { ...g, tasks: g.tasks.map(t => (t.id === u.taskId ? { ...t, status } : t)) } : g)
      setGroups(gs => (gs ? patch(gs) : gs))
      if (pending.current) pending.current = patch(pending.current)
      setTick(n => n + 1)
    }
    liveListeners.add(onUpdate)
    // Flush an unsaved edit if the page is left mid-typing.
    return () => {
      liveListeners.delete(onUpdate)
      if (pending.current) window.api.saveTaskGroups(pending.current)
    }
  }, [])

  /** Update locally right away; write to disk shortly after (typing shouldn't save every keystroke). */
  const commit = (next: TaskGroup[]) => {
    setGroups(next)
    pending.current = next
    if (saveTimer.current) window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => {
      if (pending.current) window.api.saveTaskGroups(pending.current)
      pending.current = null
    }, 400)
  }

  const group = groups?.find(g => g.id === selectedId) ?? groups?.[0] ?? null
  useEffect(() => {
    if (!group) return
    try { localStorage.setItem(SELECTED_KEY, group.id) } catch { /* fine */ }
  }, [group?.id])
  // A different group means a different selection.
  useEffect(() => { setChecked(new Set()); setRenaming(false); setNotice(null); setUndo(null); setEditing(null) }, [group?.id])

  const listById = useMemo(() => new Map(proxyLists.map(l => [l.id, l])), [proxyLists])
  /** Each task's own proxy: its place among the group's tasks on the same list. */
  const ranks = useMemo(() => (group ? proxyRanks(group) : new Map<string, number>()), [group])

  const updateGroup = (g: TaskGroup) => commit(groups!.map(x => (x.id === g.id ? g : x)))
  const updateTask = (id: string, patch: Partial<Task>) =>
    group && updateGroup({ ...group, tasks: group.tasks.map(t => (t.id === id ? { ...t, ...patch } : t)) })

  const openPicker = () => { setCreatingGroup(true); setPickedType(null); setNewGroupName('') }
  const closePicker = () => { setCreatingGroup(false); setPickedType(null); setNewGroupName('') }
  const pickType = (t: TaskGroupType) => {
    const n = (groups ?? []).filter(g => g.type === t.id).length + 1
    setPickedType(t)
    setNewGroupName(`${t.label} ${n}`)
  }
  const createGroup = () => {
    if (!pickedType) return
    const g = makeGroup(newGroupName || pickedType.label, pickedType.id)
    commit([...(groups ?? []), g])
    setSelectedId(g.id)
    closePicker()
  }
  const deleteGroup = () => {
    if (!group) return
    if (!confirm(`Delete "${group.name}" and its ${group.tasks.length} task${group.tasks.length === 1 ? '' : 's'}?`)) return
    void window.api.stopTasks(group.tasks.filter(t => isLive(t.id)).map(t => t.id))
    const rest = groups!.filter(g => g.id !== group.id)
    commit(rest)
    setSelectedId(rest[0]?.id ?? null)
  }
  const renameGroup = () => {
    if (group && nameDraft.trim()) updateGroup({ ...group, name: nameDraft.trim().slice(0, 80) })
    setRenaming(false)
  }

  const addOne = () => {
    if (!group) return
    // A new row copies the last task's store/product/account so filling a group is quick.
    const last = group.tasks[group.tasks.length - 1]
    // Every task needs a proxy list: without one to copy, ask for it in the create form.
    if (!last || !listById.has(last.proxyListId)) {
      setBulk(b => ({ ...b, count: 1, proxyListId: listById.has(b.proxyListId) ? b.proxyListId : '' }))
      setShowBulk(true)
      return setNotice(proxyLists.length ? 'Choose a proxy list for the new task.' : 'Create a proxy list in the Proxies section first: every task needs one.')
    }
    const { group: g, added } = addTasks(group, { store: last.store, product: last.product, url: last.url, account: last.account, quantity: last.quantity, proxyListId: last.proxyListId }, 1)
    if (!added) return setNotice(`This group is full (${MAX_TASKS_PER_GROUP} tasks).`)
    updateGroup(g)
  }
  const createBulk = () => {
    if (!group) return
    if (!listById.has(bulk.proxyListId)) return setNotice('Choose a proxy list: every task needs one.')
    const { group: g, added } = addTasks(group, bulk, bulk.count)
    updateGroup(g)
    setNotice(added < bulk.count
      ? `Created ${added} of ${bulk.count} tasks: the group is capped at ${MAX_TASKS_PER_GROUP}.`
      : `Created ${added} task${added === 1 ? '' : 's'}.`)
    setShowBulk(false)
  }

  const visible = group?.tasks ?? []
  const picked = visible.filter(t => checked.has(t.id))
  const allPicked = visible.length > 0 && picked.length === visible.length
  const toggle = (id: string) => setChecked(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  const setProxyListPicked = (proxyListId: string) => {
    if (!group || !listById.has(proxyListId)) return
    updateGroup({ ...group, tasks: group.tasks.map(t => (checked.has(t.id) ? { ...t, proxyListId } : t)) })
  }
  const setStatusPicked = (s: TaskStatus) => {
    if (!group) return
    updateGroup({ ...group, tasks: group.tasks.map(t => (checked.has(t.id) ? { ...t, status: s } : t)) })
  }
  const deletePicked = () => {
    if (!group || !picked.length) return
    if (!confirm(`Delete ${picked.length} task${picked.length === 1 ? '' : 's'}?`)) return
    void window.api.stopTasks(picked.filter(t => isLive(t.id)).map(t => t.id))
    updateGroup({ ...group, tasks: group.tasks.filter(t => !checked.has(t.id)) })
    setChecked(new Set())
  }
  const duplicatePicked = () => {
    if (!group) return
    const { group: g, added } = duplicateTasks(group, picked.map(t => t.id))
    updateGroup(g)
    if (added < picked.length) setNotice(`Duplicated ${added} of ${picked.length}: the group is capped at ${MAX_TASKS_PER_GROUP}.`)
  }

  // Running tasks in the hidden browser.
  const start = (ts: Task[]) => {
    const idle = ts.filter(t => !isLive(t.id))
    const hasProxy = (t: Task) => !!listById.get(t.proxyListId)?.proxies.length
    const noLink = idle.filter(t => !validLink(t.url))
    const noProxy = idle.filter(t => validLink(t.url) && !hasProxy(t))
    const ok = idle.filter(t => validLink(t.url) && hasProxy(t))
    const problems = [
      noLink.length ? `${noLink.length} task${noLink.length === 1 ? ' has' : 's have'} no valid link (http/https)` : '',
      noProxy.length ? `${noProxy.length} task${noProxy.length === 1 ? ' has' : 's have'} no proxy list, or an empty one` : ''
    ].filter(Boolean)
    if (problems.length) setNotice(`${problems.join('; ')}. Edit ${noLink.length + noProxy.length === 1 ? 'it' : 'them'} first.`)
    if (!ok.length) return
    void window.api.startTasks(ok.map(t => ({ taskId: t.id, url: t.url, proxyListId: t.proxyListId, rank: ranks.get(t.id) ?? 0 })))
  }
  const stop = (ts: Task[]) => {
    const ids = ts.filter(t => isLive(t.id) || t.status === 'running').map(t => t.id)
    if (ids.length) void window.api.stopTasks(ids)
    // Nothing open for these (e.g. after a restart): just set them back to idle.
    const stale = ids.filter(id => !isLive(id))
    if (stale.length && group) updateGroup({ ...group, tasks: group.tasks.map(t => (stale.includes(t.id) ? { ...t, status: 'idle' } : t)) })
  }
  const show = (t: Task, i: number) =>
    window.api.showTask(t.id, `Task ${i + 1}${t.product ? ` · ${t.product}` : ''}`).catch((e: Error) => setNotice(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')))

  // Row actions.
  const startStop = (t: Task) => (isLive(t.id) || t.status === 'running' ? stop([t]) : start([t]))
  const duplicateOne = (t: Task) => {
    if (!group) return
    const i = group.tasks.findIndex(x => x.id === t.id)
    const { group: g, added } = duplicateTasks(group, [t.id])
    if (!added) return setNotice(`This group is full (${MAX_TASKS_PER_GROUP} tasks).`)
    // Put the copy right under the original.
    const copy = g.tasks[g.tasks.length - 1]
    const tasks = g.tasks.slice(0, -1)
    tasks.splice(i + 1, 0, copy)
    updateGroup({ ...g, tasks })
  }
  const deleteOne = (t: Task) => {
    if (!group) return
    const index = group.tasks.findIndex(x => x.id === t.id)
    if (isLive(t.id)) void window.api.stopTasks([t.id])
    updateGroup({ ...group, tasks: group.tasks.filter(x => x.id !== t.id) })
    setChecked(prev => { const n = new Set(prev); n.delete(t.id); return n })
    setUndo({ task: t, index, groupId: group.id })
    setNotice(null)
  }
  const undoDelete = () => {
    if (!undo || !groups) return
    const g = groups.find(x => x.id === undo.groupId)
    if (g && roomLeft(g) > 0) {
      const tasks = [...g.tasks]
      tasks.splice(Math.min(undo.index, tasks.length), 0, undo.task)
      updateGroup({ ...g, tasks })
    }
    setUndo(null)
  }
  const saveEdit = (t: Task) => {
    updateTask(t.id, {
      store: t.store, product: t.product.slice(0, 500), url: t.url.trim().slice(0, 2000), size: t.size.slice(0, 40),
      quantity: Math.max(1, Math.min(99, Math.round(t.quantity) || 1)), account: t.account, status: t.status, proxyListId: t.proxyListId
    })
    setEditing(null)
  }

  const counts = useMemo(() => {
    const c = Object.fromEntries(TASK_STATUSES.map(s => [s, 0])) as Record<TaskStatus, number>
    for (const t of visible) c[t.status]++
    return c
  }, [visible])

  if (!groups) return null
  const room = group ? roomLeft(group) : 0
  const full = !!group && room === 0

  return (
    <div className="tasks">
      <datalist id="task-accounts">{accounts.map(a => <option key={a.id} value={a.user} />)}</datalist>

      <aside className="tg-side">
        <div className="tg-side-head">
          <h2>Task groups</h2>
          <button className="ghost small-btn" aria-expanded={creatingGroup} onClick={() => (creatingGroup ? closePicker() : openPicker())}>+ New</button>
        </div>
        {creatingGroup && !pickedType && (
          <div className="tg-new" role="dialog" aria-label="Choose a task group type" onKeyDown={e => e.key === 'Escape' && closePicker()}>
            <div className="tg-new-title">Choose a type</div>
            <ul className="tg-types">
              {TASK_GROUP_TYPES.map((t, i) => (
                <li key={t.id}>
                  <button className="tg-type" autoFocus={i === 0} onClick={() => pickType(t)}>
                    <span className="tg-type-icon" aria-hidden="true">{t.label.charAt(0)}</span>
                    <span>{t.label}</span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="row-end">
              <button className="ghost small-btn" onClick={closePicker}>Cancel</button>
            </div>
          </div>
        )}
        {creatingGroup && pickedType && (
          <form className="tg-new" onSubmit={e => { e.preventDefault(); createGroup() }}>
            <div className="tg-new-title">New <strong>{pickedType.label}</strong> group</div>
            <input autoFocus aria-label="Group name" placeholder="Group name" value={newGroupName} maxLength={80}
              onChange={e => setNewGroupName(e.target.value)} onKeyDown={e => e.key === 'Escape' && closePicker()} />
            <div className="row-end">
              <button type="button" className="ghost small-btn" onClick={() => setPickedType(null)}>Back</button>
              <button type="submit" className="primary small-btn">Create</button>
            </div>
          </form>
        )}
        <ul className="tg-list">
          {groups.map(g => (
            <li key={g.id}>
              <button className={`tg-item ${g.id === group?.id ? 'on' : ''}`} onClick={() => setSelectedId(g.id)}>
                <span className="tg-item-text">
                  <span className="tg-name">{g.name}</span>
                  {groupTypeLabel(g.type) && <span className="tg-kind">{groupTypeLabel(g.type)}</span>}
                </span>
                <span className={`tg-count ${g.tasks.length >= MAX_TASKS_PER_GROUP ? 'full' : ''}`}>{g.tasks.length}/{MAX_TASKS_PER_GROUP}</span>
              </button>
            </li>
          ))}
        </ul>
        {!groups.length && !creatingGroup && <p className="muted small tg-hint">No groups yet. Create one to start adding tasks.</p>}
      </aside>

      <section className="tg-main">
        {!group ? (
          <div className="empty tg-empty">
            <h2>Create your first task group</h2>
            <p className="muted">Groups hold up to {MAX_TASKS_PER_GROUP} tasks each, for example one group per drop or per store.</p>
            <button className="primary" onClick={openPicker}>+ New task group</button>
          </div>
        ) : (
          <>
            <div className="tg-head">
              <div className="tg-title">
                {renaming ? (
                  <input className="tg-rename" autoFocus value={nameDraft} maxLength={80} aria-label="Group name"
                    onChange={e => setNameDraft(e.target.value)} onBlur={renameGroup}
                    onKeyDown={e => { if (e.key === 'Enter') renameGroup(); if (e.key === 'Escape') setRenaming(false) }} />
                ) : (
                  <h1 title="Click to rename"><button className="tg-name-btn" onClick={() => { setNameDraft(group.name); setRenaming(true) }}>{group.name}</button></h1>
                )}
                <div className="tg-cap">
                  {groupTypeLabel(group.type) && <span className="tg-kind-badge">{groupTypeLabel(group.type)}</span>}
                  <div className="tg-meter" aria-hidden="true"><div style={{ width: `${(group.tasks.length / MAX_TASKS_PER_GROUP) * 100}%` }} className={full ? 'full' : ''} /></div>
                  <span className={full ? 'warn' : 'muted'}>{group.tasks.length} / {MAX_TASKS_PER_GROUP} tasks{full ? ' · full' : ''}</span>
                </div>
              </div>
              <div className="tg-actions">
                <button className="ghost" onClick={() => start(group.tasks)} disabled={!group.tasks.length}>Start all</button>
                <button className="ghost" onClick={() => stop(group.tasks)} disabled={!group.tasks.some(t => isLive(t.id) || t.status === 'running')}>Stop all</button>
                <button className="ghost" onClick={addOne} disabled={full}>+ Add task</button>
                <button className="primary" onClick={() => { setBulk(b => ({ ...b, count: Math.min(b.count, room) || 1 })); setShowBulk(v => !v) }} disabled={full}>Bulk create</button>
                <button className="ghost danger-text" onClick={deleteGroup}>Delete group</button>
              </div>
            </div>

            {notice && <div className="notice info row-between" onClick={() => setNotice(null)}><span>{notice}</span><span className="muted small">dismiss</span></div>}

            {undo && (
              <div className="notice info row-between">
                <span>Task deleted.</span>
                <span className="row-end">
                  <button className="ghost small-btn" onClick={undoDelete}>Undo</button>
                  <button className="ghost small-btn" aria-label="Dismiss" onClick={() => setUndo(null)}>×</button>
                </span>
              </div>
            )}

            {showBulk && !full && (
              <form className="tg-bulk" onSubmit={e => { e.preventDefault(); createBulk() }}>
                <label className="tg-count-field">How many
                  <input type="number" min={1} max={room} value={bulk.count} required
                    onChange={e => setBulk({ ...bulk, count: Math.max(1, Math.min(room, Number(e.target.value) || 1)) })} />
                  <span className="muted small">{room} slot{room === 1 ? '' : 's'} left</span>
                </label>
                <label>Store
                  <select value={bulk.store} onChange={e => setBulk({ ...bulk, store: e.target.value })}>
                    {storeOptions(bulk.store).map(s => <option key={s} value={s}>{s || 'Choose a store'}</option>)}
                  </select>
                </label>
                <label>Product / SKU<input value={bulk.product} placeholder="Name or SKU" onChange={e => setBulk({ ...bulk, product: e.target.value })} /></label>
                <label className="tg-link-field">Link<input type="url" value={bulk.url} placeholder="https://…" onChange={e => setBulk({ ...bulk, url: e.target.value })} /></label>
                <label>Size<input value={bulk.size} placeholder="One size" onChange={e => setBulk({ ...bulk, size: e.target.value })} /></label>
                <label>Qty<input type="number" min={1} max={99} value={bulk.quantity} onChange={e => setBulk({ ...bulk, quantity: Number(e.target.value) || 1 })} /></label>
                <label>Account<input list="task-accounts" value={bulk.account} placeholder="email" onChange={e => setBulk({ ...bulk, account: e.target.value })} /></label>
                <ProxyListField lists={proxyLists} value={bulk.proxyListId} onChange={proxyListId => setBulk({ ...bulk, proxyListId })} onOpenProxies={onOpenProxies}
                  hint={sharingHint(listById.get(bulk.proxyListId), group, bulk.count)} />
                <div className="tg-bulk-go">
                  <button type="button" className="ghost" onClick={() => setShowBulk(false)}>Cancel</button>
                  <button type="submit" className="primary" disabled={!listById.has(bulk.proxyListId)}
                    title={listById.has(bulk.proxyListId) ? undefined : 'Choose a proxy list first'}>Create {bulk.count} task{bulk.count === 1 ? '' : 's'}</button>
                </div>
              </form>
            )}

            <div className="tg-statusline">
              {TASK_STATUSES.map(s => (
                <span key={s} className="badge" style={{ color: TASK_STATUS_META[s].color, background: `${TASK_STATUS_META[s].color}1f` }}>
                  {TASK_STATUS_META[s].label} {counts[s]}
                </span>
              ))}
            </div>

            {picked.length > 0 && (
              <div className="bulkbar">
                <strong>{picked.length} selected</strong>
                <div className="bulk-actions">
                  <select value="" aria-label="Set status" onChange={e => e.target.value && setStatusPicked(e.target.value as TaskStatus)}>
                    <option value="">Set status to…</option>
                    {TASK_STATUSES.map(s => <option key={s} value={s}>{TASK_STATUS_META[s].label}</option>)}
                  </select>
                  <select value="" aria-label="Set proxy list" disabled={!proxyLists.length} onChange={e => e.target.value && setProxyListPicked(e.target.value)}>
                    <option value="">Set proxy list to…</option>
                    {proxyLists.map(l => <option key={l.id} value={l.id}>{l.name} ({l.proxies.length})</option>)}
                  </select>
                  <button className="ghost" onClick={() => start(picked)}>Start</button>
                  <button className="ghost" onClick={() => stop(picked)}>Stop</button>
                  <button className="ghost" onClick={duplicatePicked} disabled={full}>Duplicate</button>
                  <button className="ghost danger-text" onClick={deletePicked}>Delete</button>
                  <button className="ghost" onClick={() => setChecked(new Set())}>Clear</button>
                </div>
              </div>
            )}

            <div className="tablewrap">
              {!group.tasks.length ? (
                <div className="empty">No tasks yet. Use <strong>+ Add task</strong> for one, or <strong>Bulk create</strong> for many.</div>
              ) : (
                <table className="tg-table">
                  <thead>
                    <tr>
                      <th className="cb"><input type="checkbox" aria-label="Select all tasks" checked={allPicked}
                        ref={el => { if (el) el.indeterminate = picked.length > 0 && !allPicked }}
                        onChange={() => setChecked(allPicked ? new Set() : new Set(visible.map(t => t.id)))} /></th>
                      <th className="num">#</th><th>Store</th><th>Product / SKU</th><th>Size</th><th>Qty</th><th>Account</th><th>Proxy</th><th>Status</th><th>Page</th><th title="Text of the page's header, checked every 30 seconds without opening it">Header</th><th className="actions-col">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {group.tasks.map((t, i) => { const lv = live.get(t.id); const on = isLive(t.id) || t.status === 'running'; return (
                      <tr key={t.id} className={checked.has(t.id) ? 'picked' : ''}>
                        <td className="cb"><input type="checkbox" aria-label={`Select task ${i + 1}`} checked={checked.has(t.id)} onChange={() => toggle(t.id)} /></td>
                        <td className="num muted">{i + 1}</td>
                        <td className="store">{t.store || <span className="muted">—</span>}</td>
                        <td className="tg-product" title={t.product}>{t.product || <span className="muted">—</span>}</td>
                        <td>{t.size || <span className="muted">—</span>}</td>
                        <td className="num-left">{t.quantity}</td>
                        <td className="muted small">{t.account || '—'}</td>
                        <td className="small"><ProxyCell list={listById.get(t.proxyListId)} rank={ranks.get(t.id) ?? 0} chosen={!!t.proxyListId} /></td>
                        <td><TaskBadge s={t.status} /></td>
                        <td className="tg-page"><PageInfo t={t} lv={lv} /></td>
                        <td className="tg-header"><HeaderText lv={lv} /></td>
                        <td className="actions-col">
                          <div className="row-actions">
                            <button className={`icon-btn start ${on ? 'on' : ''}`}
                              aria-label={on ? `Stop task ${i + 1}` : `Start task ${i + 1}`}
                              title={on ? 'Stop: closes this task and clears its page' : 'Start (open the link in a hidden tab)'} onClick={() => startStop(t)}>
                              {on ? <StopIcon /> : <PlayIcon />}
                            </button>
                            <button className={`icon-btn show ${shown.has(t.id) ? 'on' : ''}`} aria-pressed={shown.has(t.id)} aria-label={`Show task ${i + 1}`}
                              title={lv?.phase !== 'open' ? 'Start the task to show its page' : shown.has(t.id) ? 'Hide this page (it keeps its state)' : 'Show this page'}
                              onClick={() => show(t, i)} disabled={lv?.phase !== 'open'}><EyeIcon /></button>
                            <button className="icon-btn" aria-label={`Duplicate task ${i + 1}`} title="Duplicate" onClick={() => duplicateOne(t)} disabled={full}><CopyIcon /></button>
                            <button className="icon-btn" aria-label={`Edit task ${i + 1}`} title="Edit" onClick={() => setEditing({ ...t })}><EditIcon /></button>
                            <button className="icon-btn del" aria-label={`Delete task ${i + 1}`} title="Delete" onClick={() => deleteOne(t)}><TrashIcon /></button>
                          </div>
                        </td>
                      </tr>
                    ) })}
                  </tbody>
                </table>
              )}
            </div>
          </>
        )}
      </section>

      {editing && (
        <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setEditing(null) }}>
          <form className="modal" role="dialog" aria-modal="true" aria-label="Edit task"
            onSubmit={e => { e.preventDefault(); saveEdit(editing) }}
            onKeyDown={e => e.key === 'Escape' && setEditing(null)}>
            <h2>Edit task</h2>
            <div className="modal-grid">
              <label>Store
                <select autoFocus value={editing.store} onChange={e => setEditing({ ...editing, store: e.target.value })}>
                  {storeOptions(editing.store).map(x => <option key={x} value={x}>{x || 'Choose a store'}</option>)}
                </select>
              </label>
              <label>Status
                <select value={editing.status} onChange={e => setEditing({ ...editing, status: e.target.value as TaskStatus })}>
                  {TASK_STATUSES.map(x => <option key={x} value={x}>{TASK_STATUS_META[x].label}</option>)}
                </select>
              </label>
              <label className="span2">Product / SKU
                <input value={editing.product} placeholder="Name or SKU" onChange={e => setEditing({ ...editing, product: e.target.value })} />
              </label>
              <label className="span2">Link
                <input type="url" value={editing.url} placeholder="https://…" onChange={e => setEditing({ ...editing, url: e.target.value })} />
              </label>
              <label>Size<input value={editing.size} placeholder="One size" onChange={e => setEditing({ ...editing, size: e.target.value })} /></label>
              <label>Qty<input type="number" min={1} max={99} value={editing.quantity} onChange={e => setEditing({ ...editing, quantity: Number(e.target.value) || 1 })} /></label>
              <label className="span2">Account<input list="task-accounts" value={editing.account} placeholder="email" onChange={e => setEditing({ ...editing, account: e.target.value })} /></label>
              <ProxyListField className="span2" lists={proxyLists} value={editing.proxyListId} onChange={proxyListId => setEditing({ ...editing, proxyListId })} onOpenProxies={onOpenProxies} />
            </div>
            <div className="row-end">
              <button type="button" className="ghost" onClick={() => setEditing(null)}>Cancel</button>
              <button type="submit" className="primary" disabled={!listById.has(editing.proxyListId)}
                title={listById.has(editing.proxyListId) ? undefined : 'Choose a proxy list first'}>Save</button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}

/** Required proxy list picker. With no lists saved, points to the Proxies section instead. */
function ProxyListField({ lists, value, onChange, onOpenProxies, hint, className }: {
  lists: ProxyListPublic[]; value: string; onChange: (id: string) => void; onOpenProxies: () => void; hint?: string; className?: string
}) {
  if (!lists.length) {
    return (
      <div className={`proxy-field-empty ${className ?? ''}`}>
        <span className="small warn">Proxy list: none saved yet.</span>
        <button type="button" className="ghost small-btn" onClick={onOpenProxies}>Create one in Proxies</button>
      </div>
    )
  }
  const known = lists.some(l => l.id === value)
  return (
    <label className={className}>Proxy list
      <select value={known ? value : ''} required onChange={e => onChange(e.target.value)}>
        <option value="" disabled>{value && !known ? 'Deleted list: choose another' : 'Choose a proxy list'}</option>
        {lists.map(l => <option key={l.id} value={l.id}>{l.name} ({l.proxies.length})</option>)}
      </select>
      {hint && <span className="muted small">{hint}</span>}
    </label>
  )
}

/** Warns when creating `count` more tasks on a list leaves fewer proxies than tasks. */
function sharingHint(list: ProxyListPublic | undefined, group: TaskGroup, count: number): string | undefined {
  if (!list) return undefined
  const total = group.tasks.filter(t => t.proxyListId === list.id).length + count
  return total > list.proxies.length ? `${list.proxies.length} proxies for ${total} tasks on this list: some will share.` : undefined
}

/** The list a task uses and the proxy it gets from it. */
function ProxyCell({ list, rank, chosen }: { list?: ProxyListPublic; rank: number; chosen: boolean }) {
  if (!list) return <span className="warn">{chosen ? 'List deleted' : 'None'}</span>
  const p = proxyForIndex(list.proxies, rank)
  if (!p) return <span className="warn" title={list.name}>{list.name} · empty</span>
  const host = p.server.replace(/^\w+:\/\//, '')
  return (
    <span className="tg-proxy" title={`${list.name}: proxy ${(rank % list.proxies.length) + 1} of ${list.proxies.length} (${host})`}>
      <span className="tg-proxy-list">{list.name}</span>
      <span className="muted mono">{host}</span>
    </span>
  )
}

/** The watched header text of an open task. Re-keyed on change so it flashes when it updates. */
function HeaderText({ lv }: { lv?: RunUpdate }) {
  if (lv?.phase !== 'open' || lv.headerText === undefined) return <span className="muted small">—</span>
  if (lv.headerText === null) return <span className="muted small" title="No <h1 id=&quot;headertext&quot;> on this page (checked every 30s)">Not on page</span>
  return <span key={lv.headerText} className="tg-header-text" title={`${lv.headerText}\n\nChecked every 30 seconds`}>{lv.headerText || <span className="muted">(empty)</span>}</span>
}

function PageInfo({ t, lv }: { t: Task; lv?: RunUpdate }) {
  if (!lv || lv.phase === 'stopped') {
    return t.url
      ? <span className="muted small tg-url" title={t.url}>{t.url.replace(/^https?:\/\//, '')}</span>
      : <span className="muted small">No link</span>
  }
  if (lv.phase === 'queued') return <span className="muted small">Waiting for a slot…</span>
  const via = lv.proxy ? <span className="tg-via muted small" title={`Connects through ${lv.proxy}`}>via {lv.proxy}</span> : null
  if (lv.phase === 'loading') return <span className="tg-pageinfo"><span className="small tg-loading">Loading…</span>{via}</span>
  if (lv.phase === 'error') return <span className="tg-pageinfo"><span className="small warn" title={lv.error}>{lv.error}</span>{via}</span>
  const bad = (lv.httpStatus ?? 200) >= 400
  return (
    <span className="tg-pageinfo" title={lv.url}>
      {lv.httpStatus && <span className={`tg-http ${bad ? 'bad' : ''}`}>{lv.httpStatus}</span>}
      <span className="tg-pagetitle">{lv.title || lv.url}</span>
      {via}
    </span>
  )
}

function TaskBadge({ s }: { s: TaskStatus }) {
  const m = TASK_STATUS_META[s]
  return <span className="badge" style={{ color: m.color, background: `${m.color}1f` }}>{m.label}</span>
}

const ico = { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true }
function PlayIcon() { return <svg {...ico}><path d="M7 4.5v15l12-7.5z" fill="currentColor" /></svg> }
function StopIcon() { return <svg {...ico}><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" /></svg> }
function CopyIcon() { return <svg {...ico}><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></svg> }
function EditIcon() { return <svg {...ico}><path d="M4 20h4L19 9l-4-4L4 16z" /><path d="M13.5 6.5l4 4" /></svg> }
function EyeIcon() { return <svg {...ico}><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></svg> }
function TrashIcon() { return <svg {...ico}><path d="M4 7h16" /><path d="M9 7V4h6v3" /><path d="M6 7l1 13h10l1-13" /></svg> }
