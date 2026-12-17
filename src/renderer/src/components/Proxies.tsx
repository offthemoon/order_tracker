import { useEffect, useMemo, useState } from 'react'
import { MAX_PROXIES, MAX_PROXY_LISTS, parseProxyList, type ProxyListAction, type ProxyListPublic, type TaskGroup } from '@shared/tasks'

const SELECTED_KEY = 'order-tracker.proxyList'

const ipcMessage = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const shortServer = (s: string) => s.replace(/^http:\/\//, '')

/**
 * Saved proxy lists. Tasks pick one of these lists and each task gets its own proxy from it.
 * Passwords never come back to this window: rows only say whether one is saved.
 */
export default function Proxies() {
  const [lists, setLists] = useState<ProxyListPublic[] | null>(null)
  const [groups, setGroups] = useState<TaskGroup[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    try { return localStorage.getItem(SELECTED_KEY) } catch { return null }
  })
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [paste, setPaste] = useState('')
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [notice, setNotice] = useState<{ kind: 'info' | 'err'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    window.api.getProxyLists().then(setLists).catch(e => { setLists([]); setNotice({ kind: 'err', text: ipcMessage(e) }) })
    window.api.getTaskGroups().then(setGroups).catch(() => {})
  }, [])

  const list = lists?.find(l => l.id === selectedId) ?? lists?.[0] ?? null
  useEffect(() => {
    if (!list) return
    try { localStorage.setItem(SELECTED_KEY, list.id) } catch { /* fine */ }
  }, [list?.id])
  useEffect(() => { setChecked(new Set()); setRenaming(false); setPaste('') }, [list?.id])

  /** Tasks using each list, for the counts and the delete warning. */
  const usage = useMemo(() => {
    const m = new Map<string, number>()
    for (const g of groups) for (const t of g.tasks) if (t.proxyListId) m.set(t.proxyListId, (m.get(t.proxyListId) ?? 0) + 1)
    return m
  }, [groups])

  const act = async (a: ProxyListAction): Promise<ProxyListPublic[] | null> => {
    setBusy(true)
    try {
      const next = await window.api.proxyListAction(a)
      setLists(next)
      return next
    } catch (e) {
      setNotice({ kind: 'err', text: ipcMessage(e) })
      return null
    } finally {
      setBusy(false)
    }
  }

  const create = async () => {
    const before = new Set(lists?.map(l => l.id))
    const next = await act({ kind: 'create', name: newName })
    if (!next) return
    const made = next.find(l => !before.has(l.id))
    if (made) setSelectedId(made.id)
    setCreating(false); setNewName(''); setNotice(null)
  }
  const rename = async () => {
    setRenaming(false)
    if (list && nameDraft.trim() && nameDraft.trim() !== list.name) await act({ kind: 'rename', listId: list.id, name: nameDraft })
  }
  const remove = async () => {
    if (!list) return
    const used = usage.get(list.id) ?? 0
    const warn = used ? `\n\n${used} task${used === 1 ? ' uses' : 's use'} it and won't start until you pick another list for ${used === 1 ? 'it' : 'them'}.` : ''
    if (!confirm(`Delete "${list.name}" and its ${list.proxies.length} prox${list.proxies.length === 1 ? 'y' : 'ies'}?${warn}`)) return
    const next = await act({ kind: 'delete', listId: list.id })
    if (next) setSelectedId(next[0]?.id ?? null)
  }

  const parsed = paste.trim() ? parseProxyList(paste) : null
  const addProxies = async () => {
    if (!list || !parsed || 'error' in parsed) return
    const before = list.proxies.length
    const next = await act({ kind: 'add', listId: list.id, text: paste })
    if (!next) return
    const after = next.find(l => l.id === list.id)?.proxies.length ?? before
    const added = after - before
    const skipped = parsed.proxies.length - added
    setPaste('')
    setNotice({ kind: 'info', text: `Added ${added} prox${added === 1 ? 'y' : 'ies'}${skipped ? ` (${skipped} already in this list)` : ''}.` })
  }
  const removeProxies = async (ids: string[]) => {
    if (!list || !ids.length) return
    if (ids.length > 1 && !confirm(`Remove ${ids.length} proxies from "${list.name}"?`)) return
    if (await act({ kind: 'remove', listId: list.id, proxyIds: ids })) {
      setChecked(prev => { const n = new Set(prev); ids.forEach(id => n.delete(id)); return n })
    }
  }

  if (!lists) return null
  const proxies = list?.proxies ?? []
  const allPicked = proxies.length > 0 && proxies.every(p => checked.has(p.id))
  const pickedCount = proxies.filter(p => checked.has(p.id)).length
  const toggle = (id: string) => setChecked(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  const used = list ? usage.get(list.id) ?? 0 : 0

  return (
    <div className="tasks">
      <aside className="tg-side">
        <div className="tg-side-head">
          <h2>Proxy lists</h2>
          <button className="ghost small-btn" aria-expanded={creating} disabled={lists.length >= MAX_PROXY_LISTS}
            onClick={() => { setCreating(v => !v); setNewName(`Proxy list ${lists.length + 1}`) }}>+ New</button>
        </div>
        {creating && (
          <form className="tg-new" onSubmit={e => { e.preventDefault(); void create() }}>
            <div className="tg-new-title">New proxy list</div>
            <input autoFocus aria-label="List name" placeholder="List name" value={newName} maxLength={80}
              onChange={e => setNewName(e.target.value)} onKeyDown={e => e.key === 'Escape' && setCreating(false)} />
            <div className="row-end">
              <button type="button" className="ghost small-btn" onClick={() => setCreating(false)}>Cancel</button>
              <button type="submit" className="primary small-btn" disabled={busy}>Create</button>
            </div>
          </form>
        )}
        <ul className="tg-list">
          {lists.map(l => (
            <li key={l.id}>
              <button className={`tg-item ${l.id === list?.id ? 'on' : ''}`} onClick={() => setSelectedId(l.id)}>
                <span className="tg-item-text">
                  <span className="tg-name">{l.name}</span>
                  <span className="tg-kind">{usage.get(l.id) ? `${usage.get(l.id)} task${usage.get(l.id) === 1 ? '' : 's'}` : 'unused'}</span>
                </span>
                <span className={`tg-count ${l.proxies.length ? '' : 'full'}`}>{l.proxies.length}</span>
              </button>
            </li>
          ))}
        </ul>
        {!lists.length && !creating && <p className="muted small tg-hint">No proxy lists yet. Create one, then pick it when creating tasks.</p>}
      </aside>

      <section className="tg-main">
        {notice && (
          <div className={`notice ${notice.kind} row-between`} onClick={() => setNotice(null)}>
            <span>{notice.text}</span><span className="muted small">dismiss</span>
          </div>
        )}
        {!list ? (
          <div className="empty tg-empty">
            <h2>Create your first proxy list</h2>
            <p className="muted">Tasks must use a proxy list. Each task gets its own proxy from the list it uses: the 1st task on a list gets proxy 1, the 2nd gets proxy 2, and so on.</p>
            <button className="primary" onClick={() => { setCreating(true); setNewName('Proxy list 1') }}>+ New proxy list</button>
          </div>
        ) : (
          <>
            <div className="tg-head">
              <div className="tg-title">
                {renaming ? (
                  <input className="tg-rename" autoFocus value={nameDraft} maxLength={80} aria-label="List name"
                    onChange={e => setNameDraft(e.target.value)} onBlur={() => void rename()}
                    onKeyDown={e => { if (e.key === 'Enter') void rename(); if (e.key === 'Escape') setRenaming(false) }} />
                ) : (
                  <h1 title="Click to rename"><button className="tg-name-btn" onClick={() => { setNameDraft(list.name); setRenaming(true) }}>{list.name}</button></h1>
                )}
                <div className="tg-cap">
                  <span className="muted">{list.proxies.length} / {MAX_PROXIES} proxies · {used ? `used by ${used} task${used === 1 ? '' : 's'}` : 'not used by any task'}</span>
                </div>
              </div>
              <div className="tg-actions">
                <button className="ghost danger-text" onClick={() => void remove()} disabled={busy}>Delete list</button>
              </div>
            </div>

            <form className="proxy-add" onSubmit={e => { e.preventDefault(); void addProxies() }}>
              <label className="proxy-list-label">Add proxies
                <textarea rows={5} value={paste} spellCheck={false} autoComplete="off"
                  placeholder={'Paste one per line:\nhost:port\nhost:port:username:password'}
                  onChange={e => setPaste(e.target.value)} />
              </label>
              <div className="row-between">
                <span className={`small ${parsed && 'error' in parsed ? 'warn' : 'muted'}`} role={parsed && 'error' in parsed ? 'alert' : undefined}>
                  {!parsed ? 'Passwords are encrypted with your system keychain.'
                    : 'error' in parsed ? parsed.error
                    : `${parsed.proxies.length} prox${parsed.proxies.length === 1 ? 'y' : 'ies'} ready to add.`}
                </span>
                <button type="submit" className="primary" disabled={busy || !parsed || 'error' in parsed}>Add to list</button>
              </div>
            </form>

            {pickedCount > 0 && (
              <div className="bulkbar">
                <strong>{pickedCount} selected</strong>
                <div className="bulk-actions">
                  <button className="ghost danger-text" onClick={() => void removeProxies(proxies.filter(p => checked.has(p.id)).map(p => p.id))} disabled={busy}>Remove</button>
                  <button className="ghost" onClick={() => setChecked(new Set())}>Clear</button>
                </div>
              </div>
            )}

            <div className="tablewrap">
              {!proxies.length ? (
                <div className="empty">This list is empty. Paste proxies above to add them.</div>
              ) : (
                <table className="tg-table">
                  <thead>
                    <tr>
                      <th className="cb"><input type="checkbox" aria-label="Select all proxies" checked={allPicked}
                        ref={el => { if (el) el.indeterminate = pickedCount > 0 && !allPicked }}
                        onChange={() => setChecked(allPicked ? new Set() : new Set(proxies.map(p => p.id)))} /></th>
                      <th className="num">#</th><th>Address</th><th>Username</th><th>Password</th><th className="actions-col">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {proxies.map((p, i) => (
                      <tr key={p.id} className={checked.has(p.id) ? 'picked' : ''}>
                        <td className="cb"><input type="checkbox" aria-label={`Select proxy ${i + 1}`} checked={checked.has(p.id)} onChange={() => toggle(p.id)} /></td>
                        <td className="num muted">{i + 1}</td>
                        <td className="mono">{shortServer(p.server)}</td>
                        <td className="muted small">{p.username || '—'}</td>
                        <td className="muted small">{p.hasPassword ? 'saved' : '—'}</td>
                        <td className="actions-col">
                          <div className="row-actions">
                            <button className="icon-btn del" aria-label={`Remove proxy ${i + 1}`} title="Remove" disabled={busy}
                              onClick={() => void removeProxies([p.id])}><TrashIcon /></button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  )
}

function TrashIcon() {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 7h16" /><path d="M9 7V4h6v3" /><path d="M6 7l1 13h10l1-13" />
    </svg>
  )
}
