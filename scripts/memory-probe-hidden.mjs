// Idle-memory harness for a genuinely HIDDEN tab.
//
// Unlike memory-probe-auth.mjs (headless, reports visible, forces GC), this
// one expects a HEADFUL Chrome started with --remote-debugging-port=9223,
// minimizes the window so the page goes hidden/occluded, then samples
// Performance.getMetrics every 30 s WITHOUT forcing garbage collection —
// natural accumulation is the signal.
//
// Usage:
//   node scripts/memory-probe-hidden.mjs <url> <minutes> [--auth]
//
// --auth injects the stubbed Launchpad SDK so the app signs in as the seeded
// teacher account (same stub as memory-probe-auth.mjs).
import { execSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

const url = process.argv[2] ?? 'http://localhost:4173/#/login'
const minutes = Number(process.argv[3] ?? '30')
const auth = process.argv.includes('--auth')
const DEBUG_PORT = Number(process.env.PROBE_PORT ?? '9223')
const PROFILE_DIR = process.env.PROBE_PROFILE ?? '/tmp/chrome-mem-probe-hidden'

const INJECTED = `
(() => {
  const user = {
    sub: 'probe-sub-0001',
    email: 'jamie.thompson@shsid.org.cn',
    name: 'Jamie Thompson',
    org: 'shsid',
    verified: true,
    vid: 'ABCD1234-EF56',
  }
  window.LaunchpadAuth = {
    ready: async () => ({ user }),
    signIn() {},
    signOut() {},
    user,
    state: { accessToken: 'probe-token' },
  }
  const realFetch = window.fetch.bind(window)
  window.fetch = (input, init) => {
    const u = typeof input === 'string' ? input : input.url
    if (u.includes('/dashboard-api/oauth/userinfo')) {
      return Promise.resolve(new Response(JSON.stringify(user), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }))
    }
    return realFetch(input, init)
  }
})()
`

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let nextId = 1
    const pending = new Map()
    ws.onopen = () =>
      resolve({
        send(method, params = {}, sessionId) {
          const id = nextId++
          return new Promise((res, rej) => {
            pending.set(id, { res, rej })
            ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
          })
        },
        close() {
          ws.close()
        },
      })
    ws.onerror = (e) => reject(new Error(`ws error: ${e.message ?? 'unknown'}`))
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id)
        pending.delete(msg.id)
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result)
      }
    }
  })
}

function chromeRssMB() {
  try {
    const out = execSync(
      `ps -Ao rss,command | grep '${PROFILE_DIR}' | grep -v grep | awk '{s+=$1} END {print s}'`,
    ).toString().trim()
    return Number(out) / 1024
  } catch {
    return NaN
  }
}

const WANTED = ['JSHeapUsedSize', 'JSHeapTotalSize', 'Nodes', 'JSEventListeners', 'Documents', 'Resources']

async function main() {
  const version = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`).then((r) => r.json())
  const browser = await connect(version.webSocketDebuggerUrl)

  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true })
  const send = (method, params = {}) => browser.send(method, params, sessionId)

  await send('Page.enable')
  await send('Runtime.enable')
  await send('Performance.enable')
  if (auth) await send('Page.addScriptToEvaluateOnNewDocument', { source: INJECTED })
  await send('Page.navigate', { url })
  await sleep(6000)

  const { windowId } = await browser.send('Browser.getWindowForTarget', { targetId })
  if (!process.env.PROBE_VISIBLE) {
    await browser.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } })
    await sleep(2000)
  }

  const vis = await send('Runtime.evaluate', {
    expression: 'document.visibilityState',
    returnByValue: true,
  })
  console.log(`visibility after minimize: ${vis.result.value}`)

  const sample = async () => {
    const { metrics } = await send('Performance.getMetrics')
    const pick = Object.fromEntries(
      metrics.filter((m) => WANTED.includes(m.name)).map((m) => [m.name, m.value]),
    )
    return pick
  }

  const base = await sample()
  console.log(
    `t=0s heap=${(base.JSHeapUsedSize / 1048576).toFixed(1)}MB total=${(base.JSHeapTotalSize / 1048576).toFixed(1)}MB nodes=${base.Nodes} listeners=${base.JSEventListeners} docs=${base.Documents} rss=${chromeRssMB().toFixed(0)}MB`,
  )
  const t0 = Date.now()
  while (Date.now() - t0 < minutes * 60_000) {
    await sleep(30_000)
    const now = await sample()
    console.log(
      `t=${((Date.now() - t0) / 1000).toFixed(0)}s heap=${(now.JSHeapUsedSize / 1048576).toFixed(1)}MB total=${(now.JSHeapTotalSize / 1048576).toFixed(1)}MB nodes=${now.Nodes} listeners=${now.JSEventListeners} docs=${now.Documents} rss=${chromeRssMB().toFixed(0)}MB`,
    )
  }
  browser.close()
  process.exit(0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
