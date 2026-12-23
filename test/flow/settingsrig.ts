import {onTestFinished} from 'bun:test'
import type {SettingsPage} from '../../src/flow/choices.ts'
import {fillSecrets} from '../../src/flow/sources.ts'
import {readFile, put} from './git.ts'
import {eventually, newRig, secrets, send, wantCode} from './rig.ts'

/** A rig that restarts by itself when a setting changes. */
export async function settingsRig() {
  onTestFinished(() => secrets.clear())
  const r = await newRig()
  await r.stop()
  r.useConfigFile('')
  put(r.home, 'settings.json', JSON.stringify({List: [{Name: 'repo', Path: r.repo, Title: '', Out: false}]}))
  await r.serve()
  await r.c.open()
  const link = await r.page()
  const ask = async (method: string, path: string, body = '') => // a daemon that starts again may have another port
    send(method, `http://127.0.0.1:${readFile(r.home, 'daemon.port').trim()}${path}`, body, {'X-Session': await r.session(link)})
  const post = async (path: string, body: unknown, code = 200) => wantCode(path, await ask('POST', path, JSON.stringify(body)), code)
  const get = async (path: string) => JSON.parse(wantCode(path, await ask('GET', path), 200).body)
  const settled = async (what: string, ok: (p: SettingsPage) => boolean) => {
    let p: SettingsPage | undefined
    await eventually(what, async () => {
      try {
        await fillSecrets(r.current) // as serve does before a daemon starts
        const now: SettingsPage = await get('/ui/settings')
        p = now
        return !now.Restart && ok(now)
      } catch {
        return false
      }
    })
    return p!
  }
  return {r, get, post, settled}
}
