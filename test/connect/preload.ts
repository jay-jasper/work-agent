// Runs before a connector that is tested. Requests to the hosts in FAKE_HOSTS go to a server of the test, requests to
// any other host fail, and timers are SPEED times as fast.
import http from 'node:http'
import https from 'node:https'
import {syncBuiltinESMExports} from 'node:module'

const hosts = JSON.parse(process.env.FAKE_HOSTS ?? '{}') as Record<string, string>
const speed = Number(process.env.SPEED)

/** Where a request goes. x-fake-host tells the server whom it stands for. */
function moved(given: string | URL): URL {
  const url = new URL(given)
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return url
  const to = hosts[url.host] ?? hosts['*']
  if (!to) throw new Error(`the test knows no host ${url.host}`)
  const target = new URL(to)
  const ws = url.protocol.startsWith('ws')
  url.protocol = ws ? 'ws:' : 'http:'
  url.hostname = target.hostname
  url.port = target.port
  return url
}

const {fetch: realFetch, WebSocket: RealSocket, setTimeout: realTimeout, setInterval: realInterval} = globalThis
globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => {
  try {
    const from = input instanceof Request ? input.url : input
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set('x-fake-host', new URL(from).host)
    const to = moved(from)
    return input instanceof Request ? realFetch(new Request(to.href, input), {...init, headers}) : realFetch(to, {...init, headers})
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new Error(String(e)))
  }
}, {preconnect: () => {}}) as typeof fetch

globalThis.WebSocket = new Proxy(RealSocket, {
  construct: (target, [url, ...rest]: [string | URL, ...unknown[]]) => Reflect.construct(target, [moved(url).href, ...rest]) as object,
})
for (const [m, from] of [[http, 'http:'], [https, 'https:']] as const) {
  for (const name of ['request', 'get'] as const) {
    const real = http[name] as (...a: unknown[]) => http.ClientRequest
    // axios and others use node's own client: request(url, options, done) or request(options, done).
    ;(m as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      const given = typeof args[0] === 'string' || args[0] instanceof URL ? new URL(args.shift() as string) : undefined
      const o = (typeof args[0] === 'object' && args[0] !== null ? args.shift() : {}) as http.RequestOptions
      const host = given?.host ?? `${o.hostname ?? o.host}${o.port && ![80, 443].includes(Number(o.port)) ? `:${o.port}` : ''}`
      const to = moved(given ?? `${from}//${host}${o.path ?? '/'}`)
      return real({
        ...o, agent: undefined, protocol: 'http:', host: to.hostname, hostname: to.hostname, port: to.port, path: to.pathname + to.search,
        headers: {...(o.headers as Record<string, string>), 'x-fake-host': host},
      }, ...args)
    }
  }
}
syncBuiltinESMExports() // for those who import request by its name
globalThis.setTimeout = Object.assign((fn: () => void, ms = 0, ...args: unknown[]) => realTimeout(fn, ms / speed, ...args), realTimeout) as typeof setTimeout
globalThis.setInterval = Object.assign((fn: () => void, ms = 0, ...args: unknown[]) => realInterval(fn, ms / speed, ...args), realInterval) as typeof setInterval
