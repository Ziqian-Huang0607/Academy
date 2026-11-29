// Behavioral check for the background-idle fix.
//
// Signs in with the stubbed Launchpad SDK on the notes page, minimizes the
// window, and counts /__academy/notes requests while hidden (expect: none
// after the initial sync), then restores the window and expects an immediate
// catch-up sync.
//
// Usage: PROBE_PORT=9225 node scripts/verify-hidden-sync.mjs <url>
import { setTimeout as sleep } from 'node:timers/promises'

const url = process.argv[2] ?? 'http://localhost:4173/#/course/notes'
const DEBUG_PORT = Number(process.env.PROBE_PORT ?? '9225')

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
    const listeners = []
    ws.onopen = () =>
      resolve({
        send(method, params = {}, sessionId) {
          const id = nextId++
          return new Promise((res, rej) => {
            pending.set(id, { res, rej })
            ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
          })
        },
        on(fn) {
          listeners.push(fn)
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
      } else if (msg.method) {
        for (const fn of listeners) fn(msg)
      }
    }
  })
}

async function main() {
  const version = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`).then((r) => r.json())
  const browser = await connect(version.webSocketDebuggerUrl)
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true })
  const send = (method, params = {}) => browser.send(method, params, sessionId)

  let syncRequests = 0
  browser.on((msg) => {
    if (msg.method === 'Network.requestWillBeSent' && msg.params?.request?.url?.includes('/__academy/notes/state')) {
      syncRequests++
    }
  })

  await send('Page.enable')
  await send('Runtime.enable')
  await send('Network.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: INJECTED })
  await send('Page.navigate', { url })
  await sleep(8000)
  const afterLoad = syncRequests
  console.log(`sync requests during load+settle: ${afterLoad}`)

  const { windowId } = await browser.send('Browser.getWindowForTarget', { targetId })
  await browser.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } })
  await sleep(2000)
  const vis = await send('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true })
  console.log(`visibility: ${vis.result.value}`)
  const beforeHidden = syncRequests
  await sleep(70_000)
  const hiddenRequests = syncRequests - beforeHidden
  console.log(`sync requests while hidden for 70s: ${hiddenRequests}`)

  await browser.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
  await sleep(6000)
  const onReturn = syncRequests - beforeHidden - hiddenRequests
  console.log(`sync requests within 6s of becoming visible: ${onReturn}`)

  const pass = hiddenRequests === 0 && onReturn >= 1
  console.log(pass ? 'PASS: no polling while hidden; immediate catch-up on return' : 'FAIL: polling behavior unchanged')
  browser.close()
  process.exit(pass ? 0 : 1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
