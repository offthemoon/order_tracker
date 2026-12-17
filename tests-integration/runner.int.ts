// Integration check for the task runner with a real browser.
// Run: SUMMIT_BROWSER_PATH=/path/to/chrome npx tsx tests-integration/runner.int.ts
// (Leave SUMMIT_BROWSER_PATH unset to use installed Edge/Chrome.)
import http from 'node:http'
import assert from 'node:assert/strict'
import { TaskRunner, type RunUpdate } from '../src/main/runner'

async function main() {
const server = http.createServer((req, res) => {
  if (req.url === '/slow') { setTimeout(() => { res.end('<title>Slow page</title>ok') }, 400); return }
  if (req.url === '/js') { res.setHeader('content-type', 'text/html'); res.end('<title>before</title><script>document.title = "Rendered by JS: in stock"</script>'); return }
  if (req.url === '/missing') { res.statusCode = 404; res.end('<title>Not found</title>'); return }
  if (req.url === '/cookie') { res.setHeader('set-cookie', 'session=abc123; Path=/'); res.end('<title>Cookie page</title>'); return }
  res.setHeader('content-type', 'text/html'); res.end(`<title>Page ${req.url}</title><img src="/big.png">`)
})
await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`

const updates: RunUpdate[] = []
const last = (id: string) => [...updates].reverse().find(u => u.taskId === id)
const waitFor = async (pred: () => boolean, ms = 20000) => {
  const end = Date.now() + ms
  while (!pred()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 50)) }
}
const runner = new TaskRunner(u => updates.push(u), { executablePath: process.env.SUMMIT_BROWSER_PATH, maxConcurrentLoads: 3, maxOpen: 30 })

// 1. Many tabs, concurrency cap, JS-rendered info
const t0 = Date.now()
runner.start(Array.from({ length: 20 }, (_, i) => ({ taskId: 't' + i, url: `${base}/p${i}` })))
runner.start([{ taskId: 'js', url: `${base}/js` }, { taskId: 'nf', url: `${base}/missing` }, { taskId: 'bad', url: 'not a link' }, { taskId: 'ck', url: `${base}/cookie` }])
let maxLoading = 0
const ids = [...Array.from({ length: 20 }, (_, i) => 't' + i), 'js', 'nf', 'ck']
await waitFor(() => {
  maxLoading = Math.max(maxLoading, (runner as unknown as { loading: Set<string> }).loading.size)
  return ids.every(id => ['open', 'error'].includes(last(id)?.phase ?? ''))
})
console.log(`23 tabs opened in ${Date.now() - t0} ms, peak concurrent loads ${maxLoading}`)
assert.ok(maxLoading <= 3)
assert.ok(ids.filter(i => i.startsWith('t')).every(i => last(i)!.phase === 'open'))
assert.equal(last('t5')!.title, 'Page /p5')
await waitFor(() => last('js')!.title === 'Rendered by JS: in stock')
console.log('JS-rendered title:', last('js')!.title)
assert.equal(last('nf')!.httpStatus, 404)
assert.equal(last('bad')!.phase, 'error')
console.log('bad link:', last('bad')!.error)

// 2. Each task has its own cookies; snapshot carries them for Show
const snap = await runner.snapshot('ck')
assert.equal(snap!.cookies.find(c => c.name === 'session')?.value, 'abc123')
assert.equal((await runner.snapshot('t1'))!.cookies.length, 0)
console.log('isolated cookies ok; snapshot url', snap!.url)

// 3. Stop, and stopping while still loading
runner.start([{ taskId: 'slow', url: `${base}/slow` }])
await runner.stop(['slow'])
await new Promise(r => setTimeout(r, 900))
assert.notEqual(last('slow')!.phase, 'open')
await runner.stop(ids)
assert.equal(runner.active, 0)
assert.equal(last('t3')!.phase, 'stopped')
console.log('stop ok; browser closed when idle:', (runner as unknown as { browser: unknown }).browser === null)

// 4. Cap on open tabs
runner.start(Array.from({ length: 32 }, (_, i) => ({ taskId: 'c' + i, url: `${base}/c${i}` })))
assert.match(last('c31')!.error ?? '', /Limit reached/)
await runner.shutdown()
server.close()
console.log('ALL RUNNER CHECKS PASSED')
}
main().catch(e => { console.error(e); process.exit(1) })
