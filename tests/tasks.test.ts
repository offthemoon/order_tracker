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
