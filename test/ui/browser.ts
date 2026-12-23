import {onTestFinished} from 'bun:test'
import {existsSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {eventually} from '../flow/rig.ts'

/** The Chrome of this computer, undefined if there is none. */
export const chrome: string | undefined = [
  process.env.CHROME_PATH ?? '', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
  Bun.which('google-chrome') ?? '', Bun.which('chromium') ?? '',
].find(p => p !== '' && existsSync(p))

interface Said { id?: number; method?: string; params?: any; result?: any; error?: {message: string} }

/** A tab without a window, driven over the DevTools protocol. */
export interface Tab {
  /** What went wrong in the page: exceptions, console errors, requests that failed. */
  errors: string[]
  /** Evaluates an expression in the page. */
  js: <T>(code: string) => Promise<T>
  /** Waits until an expression is true. */
  until: (code: string) => Promise<void>
  /** Clicks the first visible element for a selector, once there is one. */
  click: (selector: string) => Promise<void>
}

export async function openTab(url: string): Promise<Tab> {
  const profile = mkdtempSync(join(tmpdir(), 'flow-chrome-'))
  const p = Bun.spawn([chrome!, '--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1440,900',
    ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank'], {stdin: 'ignore', stdout: 'ignore', stderr: 'pipe'})
  onTestFinished(async () => {
    p.kill()
    await p.exited
    rmSync(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 100})
  })
  let said = ''
  let port = ''
  for await (const part of p.stderr) {
    said += Buffer.from(part).toString()
    port = /ws:\/\/[^:]+:(\d+)/.exec(said)?.[1] ?? ''
    if (port !== '') break
  }
  if (port === '') throw new Error(`Chrome did not start: ${said}`)
  const made = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {method: 'PUT'})
  const socket = new WebSocket(((await made.json()) as {webSocketDebuggerUrl: string}).webSocketDebuggerUrl)
  await new Promise((done, fail) => {
    socket.onopen = done
    socket.onerror = fail
  })
  const errors: string[] = []
  const waiting = new Map<number, (m: Said) => void>()
  let n = 0
  const send = (method: string, params: object = {}): Promise<any> => new Promise((done, fail) => {
    waiting.set(++n, m => (m.error ? fail(new Error(`${method}: ${m.error.message}`)) : done(m.result)))
    socket.send(JSON.stringify({id: n, method, params}))
  })
  socket.onmessage = e => {
    const m = JSON.parse(String(e.data)) as Said
    if (m.id !== undefined) waiting.get(m.id)?.(m)
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text)
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a: any) => a.description ?? a.value).join(' '))
    else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(`${m.params.entry.text} ${m.params.entry.url ?? ''}`)
    else if (m.method === 'Page.javascriptDialogOpening') void send('Page.handleJavaScriptDialog', {accept: true})
  }
  for (const domain of ['Runtime', 'Log', 'Page']) await send(`${domain}.enable`)
  await send('Page.navigate', {url})
  const js = async <T>(expression: string): Promise<T> => {
    const r = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true, userGesture: true})
    if (r.exceptionDetails) throw new Error(`${expression}: ${r.exceptionDetails.exception?.description}`)
    return r.result.value as T
  }
  const until = (code: string) => eventually(`${code}; so far: ${errors.join('; ')}`, () => js<boolean>(`!!(${code})`).catch(() => false))
  const click = async (selector: string) => {
    const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(x => x.getClientRects().length && !x.disabled)`
    await until(find)
    await js(`${find}.click()`)
  }
  return {errors, js, until, click}
}
