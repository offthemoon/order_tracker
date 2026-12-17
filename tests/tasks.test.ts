import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_TASKS_PER_GROUP, PHASE_STATUS, addTasks, duplicateTasks, makeGroup, makeTask, roomLeft, sanitizeGroups } from '../src/shared/tasks'

test('bulk create fills shared fields and stops at 100', () => {
  let g = makeGroup('PKC restock')
  let r = addTasks(g, { store: 'Pokémon Center', product: 'ETB', size: 'OS', quantity: 2, account: 'a@x.com' }, 60)
  assert.equal(r.added, 60)
  assert.equal(r.group.tasks[59].store, 'Pokémon Center')
  assert.equal(r.group.tasks[0].quantity, 2)
  assert.equal(r.group.tasks[0].status, 'idle')
  r = addTasks(r.group, {}, 60)
  assert.equal(r.added, 40)
  assert.equal(r.group.tasks.length, MAX_TASKS_PER_GROUP)
  assert.equal(roomLeft(r.group), 0)
  assert.equal(addTasks(r.group, {}, 1).added, 0)
})

test('one at a time and duplicates respect the cap', () => {
  let g = addTasks(makeGroup('x'), {}, 99).group
  const one = addTasks(g, {}, 1)
  assert.equal(one.added, 1)
  g = addTasks(makeGroup('y'), {}, 98).group
  const d = duplicateTasks(g, g.tasks.slice(0, 5).map(t => t.id))
  assert.equal(d.added, 2)
  assert.equal(d.group.tasks.length, 100)
  assert.equal(new Set(d.group.tasks.map(t => t.id)).size, 100)
})

test('quantity is clamped and blank names get a default', () => {
  const g = addTasks(makeGroup('   '), { quantity: 500 }, 1).group
  assert.equal(g.name, 'Untitled group')
  assert.equal(g.tasks[0].quantity, 99)
  assert.equal(addTasks(makeGroup('z'), { quantity: 0 }, 1).group.tasks[0].quantity, 1)
})

test('sanitize: cap on load, bad fields fixed, duplicate ids replaced, groups unlimited', () => {
  const tooMany = { id: 'g', name: 'Big', tasks: Array.from({ length: 150 }, (_, i) => ({ id: 't' + i, store: 'S', status: 'running', quantity: '3' })) }
  const out = sanitizeGroups([tooMany, { id: 'g', name: '', tasks: [{ id: 'a', status: 'weird' }, { id: 'a' }] }, null, 'x'])
  assert.equal(out.length, 2)
  assert.equal(out[0].tasks.length, 100)
  assert.equal(out[0].tasks[0].status, 'running')
  assert.equal(out[0].tasks[0].quantity, 3)
  assert.notEqual(out[1].id, out[0].id)
  assert.equal(out[1].name, 'Untitled group')
  assert.equal(out[1].tasks[0].status, 'idle')
  assert.notEqual(out[1].tasks[0].id, out[1].tasks[1].id)
  assert.equal(sanitizeGroups('nope').length, 0)
  assert.equal(sanitizeGroups(Array.from({ length: 300 }, (_, i) => ({ name: 'g' + i }))).length, 300)
})

test('group types: new groups record their type; old saved groups get the default', async () => {
  const { TASK_GROUP_TYPES, groupTypeLabel } = await import('../src/shared/tasks')
  assert.deepEqual(TASK_GROUP_TYPES.map(t => t.label), ['Dummy Name'])
  assert.equal(makeGroup('a', 'dummy').type, 'dummy')
  assert.equal(groupTypeLabel('dummy'), 'Dummy Name')
  assert.equal(sanitizeGroups([{ name: 'old' }])[0].type, 'dummy')
})

test('store list: new tasks default to the first store; older values stay selectable', async () => {
  const { TASK_STORES, storeOptions, makeTask } = await import('../src/shared/tasks')
  assert.deepEqual(TASK_STORES, ['Store 1 Test'])
  assert.equal(makeTask().store, 'Store 1 Test')
  assert.equal(addTasks(makeGroup('g'), {}, 3).group.tasks[2].store, 'Store 1 Test')
  assert.deepEqual(storeOptions('Store 1 Test'), ['Store 1 Test'])
  assert.deepEqual(storeOptions('Pokémon Center'), ['Pokémon Center', 'Store 1 Test'])
})

test('task link: kept, trimmed, defaults to empty; phases map to statuses', () => {
  const g = makeGroup('L')
  const { group } = addTasks(g, { url: '  https://example.com/p  ' }, 2)
  assert.equal(group.tasks[0].url, 'https://example.com/p')
  assert.equal(makeTask({}).url, '')
  const clean = sanitizeGroups([{ id: 'g', name: 'x', tasks: [{ id: 't', url: 42 }, { id: 'u', url: ' http://a.b ' }] }])
  assert.equal(clean[0].tasks[0].url, '')
  assert.equal(clean[0].tasks[1].url, 'http://a.b')
  assert.equal(PHASE_STATUS.open, 'running')
  assert.equal(PHASE_STATUS.error, 'failed')
  assert.equal(PHASE_STATUS.stopped, 'idle')
})

test('proxy address: normalized and validated', async () => {
  const { parseProxyServer, proxyAuthProblem } = await import('../src/shared/tasks')
  assert.deepEqual(parseProxyServer(''), { server: '' })
  assert.deepEqual(parseProxyServer(' 10.0.0.5:8080 '), { server: 'http://10.0.0.5:8080' })
  assert.deepEqual(parseProxyServer('HTTP://Proxy.Example.com:3128/'), { server: 'http://proxy.example.com:3128' })
  assert.deepEqual(parseProxyServer('socks5://127.0.0.1:1080'), { server: 'socks5://127.0.0.1:1080' })
  assert.deepEqual(parseProxyServer('https://p.example.com:443'), { server: 'https://p.example.com:443' })
  assert.deepEqual(parseProxyServer('http://p.example.com:80'), { server: 'http://p.example.com:80' })
  assert.deepEqual(parseProxyServer('[::1]:8888'), { server: 'http://[::1]:8888' })
  for (const bad of ['ftp://x:21', 'http://user:pw@x:80', 'x.example.com', 'http://x:80/path', 'not a proxy::', 'h:0', 'h:99999']) {
    assert.ok('error' in parseProxyServer(bad), bad)
  }
  assert.ok(proxyAuthProblem('socks5://h:1', 'me'))
  assert.equal(proxyAuthProblem('socks5://h:1', ''), null)
  assert.equal(proxyAuthProblem('http://h:1', 'me'), null)
})

test('proxy list: one per line, each task gets its own by position', async () => {
  const { parseProxyList, proxyForIndex } = await import('../src/shared/tasks')
  const r = parseProxyList('1.1.1.1:8000:u1:p1\n\n# comment\n2.2.2.2:8001\r\nsocks5://3.3.3.3:1080\n1.1.1.1:8000:u1:p1')
  assert.ok('proxies' in r)
  assert.deepEqual(r.proxies.map(p => p.server), ['http://1.1.1.1:8000', 'http://2.2.2.2:8001', 'socks5://3.3.3.3:1080'])
  assert.deepEqual(r.proxies[0], { server: 'http://1.1.1.1:8000', username: 'u1', password: 'p1' })
  // Task 1 → proxy 1, task 2 → proxy 2, …, then wraps.
  assert.equal(proxyForIndex(r.proxies, 0), r.proxies[0])
  assert.equal(proxyForIndex(r.proxies, 1), r.proxies[1])
  assert.equal(proxyForIndex(r.proxies, 3), r.proxies[0])
  assert.equal(proxyForIndex([], 0), null)
  assert.equal(proxyForIndex(r.proxies, -1), null)
  assert.deepEqual(parseProxyList('  \n'), { proxies: [] })
  const bad = parseProxyList('1.1.1.1:8000\nnope')
  assert.ok('error' in bad && /^Line 2/.test(bad.error))
  assert.ok('error' in parseProxyList('socks5://h:1080:me:pw'))
})

test('proxy lists: tasks keep their list, and each gets its own proxy from it', async () => {
  const { addTasks, makeGroup, proxyRanks, proxyForIndex, sanitizeGroups } = await import('../src/shared/tasks')
  let g = addTasks(makeGroup('drop'), { proxyListId: 'A' }, 3).group
  g = addTasks(g, { proxyListId: 'B' }, 2).group
  g = addTasks(g, { proxyListId: 'A' }, 1).group
  g = addTasks(g, {}, 1).group // older task with no list
  const ranks = proxyRanks(g)
  // A: tasks 1, 2, 3, 6 → ranks 0-3. B: tasks 4, 5 → ranks 0-1. No list → none.
  assert.deepEqual(g.tasks.map(t => ranks.get(t.id)), [0, 1, 2, 0, 1, 3, undefined])
  // With 2 proxies on A, the 3rd task on A wraps back to proxy 1.
  assert.equal(proxyForIndex(['p1', 'p2'], ranks.get(g.tasks[2].id)!), 'p1')
  // Saved and loaded again: the list stays; groups saved before lists existed get ''.
  assert.equal(sanitizeGroups([g])[0].tasks[0].proxyListId, 'A')
  assert.equal(sanitizeGroups([{ name: 'old', tasks: [{ id: 'x', url: 'http://a.b' }] }])[0].tasks[0].proxyListId, '')
})

test('runner: a task that cannot start is reported, a running one is left alone', async () => {
  const { TaskRunner } = await import('../src/main/runner')
  const updates: { taskId: string; phase: string; error?: string }[] = []
  const runner = new TaskRunner(u => updates.push(u), { channels: [], maxConcurrentLoads: 0 })
  runner.start([{ taskId: 'a', url: 'http://a.example' }])
  runner.fail('a', 'nope')
  runner.fail('b', 'Its proxy list is empty.')
  assert.deepEqual(updates.map(u => [u.taskId, u.phase]), [['a', 'queued'], ['b', 'error']])
  await runner.shutdown()
})

test('watched header text: collapsed, missing, or unreadable', async () => {
  const { readWatchedText, DEFAULT_RUNNER_OPTIONS } = await import('../src/main/runner')
  assert.equal(DEFAULT_RUNNER_OPTIONS.watchSelector, '#headertext')
  assert.equal(DEFAULT_RUNNER_OPTIONS.watchIntervalMs, 30_000)
  const fakePage = (count: number, text: string | Error) => ({
    locator: () => ({ first: () => ({
      count: async () => count,
      evaluate: async () => { if (text instanceof Error) throw text; return text }
    }) })
  }) as unknown as import('playwright-core').Page
  assert.equal(await readWatchedText(fakePage(1, '  You are\n in line:  42 \t'), '#headertext'), 'You are in line: 42')
  assert.equal(await readWatchedText(fakePage(0, ''), '#headertext'), null)
  assert.equal(await readWatchedText(fakePage(1, new Error('navigating')), '#headertext'), undefined)
  assert.equal((await readWatchedText(fakePage(1, 'x'.repeat(500)), '#headertext'))!.length, 300)
})

test('runner: each task loads through its own proxy', async () => {
  const { TaskRunner } = await import('../src/main/runner')
  const updates: { taskId: string; phase: string; proxy?: string }[] = []
  const runner = new TaskRunner(u => updates.push(u), { channels: [], maxConcurrentLoads: 0 })
  runner.start([
    { taskId: 'a', url: 'http://a.example', proxy: { server: 'http://1.1.1.1:8000', username: 'u', password: 'p' } },
    { taskId: 'b', url: 'http://b.example', proxy: { server: 'http://2.2.2.2:8000' } },
    { taskId: 'c', url: 'http://c.example' }
  ])
  // maxConcurrentLoads 0 keeps them queued, so no browser is launched.
  const queue = (runner as unknown as { queue: { taskId: string; proxy: unknown }[] }).queue
  assert.deepEqual(queue.map(j => [j.taskId, j.proxy]), [
    ['a', { server: 'http://1.1.1.1:8000', username: 'u', password: 'p' }],
    ['b', { server: 'http://2.2.2.2:8000', username: undefined, password: undefined }],
    ['c', null]
  ])
  await runner.shutdown()
})

test('proxy: provider format host:port:user:pass and clear errors', async () => {
  const { parseProxyServer, splitProxyLine } = await import('../src/shared/tasks')
  assert.deepEqual(splitProxyLine('12.34.56.78:8000:userName:PassWord'), { server: 'http://12.34.56.78:8000', username: 'userName', password: 'PassWord' })
  assert.deepEqual(splitProxyLine('proxy.example.com:3128:me:pa:ss'), { server: 'http://proxy.example.com:3128', username: 'me', password: 'pa:ss' })
  assert.equal(splitProxyLine('12.34.56.78:8000'), null)
  assert.equal(splitProxyLine('12.34.56:wordsWords'), null)
  const e1 = parseProxyServer('12.34.56:wordsWordsChars')
  assert.ok('error' in e1 && /port number/.test(e1.error))
  const e2 = parseProxyServer('12.34.56.78:8000:me:pw')
  assert.ok('error' in e2 && /host:port:username:password/.test(e2.error))
})
