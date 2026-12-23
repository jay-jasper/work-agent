import {createHash} from 'node:crypto'
import {basename} from 'node:path'
import {Fault} from '../errors.ts'
import type {Routes} from './api.ts'
import type {Daemon} from './daemon.ts'
import {git} from './repo.ts'
import type {Runner} from './runner.ts'
import type {Task} from './types.ts'

// Looks for passwords and keys in what a task adds, before it is merged or pushed. No model sees it.

/** Something that looks like a secret. Shown never has all of it. */
export interface Leak {
  /** Hash of the secret, or of all of a file or key, by which the user says that it is none. */
  ID: string
  File: string
  Line: number
  What: string
  Shown: string
  /** It is only in an earlier commit of the branch, which would be passed on too. */
  Past: boolean
}

const KNOWN: readonly [what: string, form: RegExp][] = [
  ['私钥', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g],
  ['AWS 密钥', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/g],
  ['GitLab token', /\bgl(?:pat|ptt|dt|rt)-[A-Za-z0-9_-]{20,}/g],
  ['Slack token', /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g],
  ['Anthropic 密钥', /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ['OpenAI 密钥', /\bsk-(?!ant-)(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g],
  ['Google 密钥', /\bAIza[A-Za-z0-9_-]{35}/g],
  ['Stripe 密钥', /\b[rs]k_live_[A-Za-z0-9]{20,}/g],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['Telegram 机器人 token', /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g],
  ['SendGrid 密钥', /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ['网址里的密码', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"`${}<>]+:([^\s:/@'"`${}<>]{6,})@/g],
]
/** A name that says what it is, and a text for its value. */
const NAMED = /(?:passw(?:or)?d|passwd|secret|token|api[_-]?(?:key|hash)|access[_-]?key|private[_-]?key|credential)[\w-]*["']?\s*(?::=|[:=])\s*(["'`]?)([^\s"'`,;]{12,})\1/gi
/** What people write where a secret goes. */
const SAMPLE = /example|sample|dummy|fake|placeholder|change[_-]?me|your[_-]|xxxx|\*\*\*|\.\.\.|1234567|abcdef|^(?:password|passwd|secret|postgres|test\w*)$|[${}<>()[\]]/i
const FILES = /^(?:\.env(?!\.(?:example|sample|template|dist)$)(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:pem|p12|pfx|jks|keystore|key))$/i
const maxShown = 50
/** A long line, as of a minified file, is looked at in pieces that overlap. */
const PIECE = 5000
const OVERLAP = 500

/** Bits for each character. Words are far below 3.5, random keys above it. */
function entropy(s: string): number {
  let sum = 0
  for (const n of Map.groupBy(s, c => c).values()) sum -= (n.length / s.length) * Math.log2(n.length / s.length)
  return sum
}

const idOf = (secret: string): string => createHash('sha256').update(secret).digest('hex').slice(0, 24)
const masked = (s: string): string => `${s.slice(0, Math.min(4, Math.floor(s.length / 4)))}…（共 ${s.length} 个字符）`

/** Has the form of names or a path, and no part of it, nor all of it, is a random key. */
const isPath = (s: string): boolean => /^[\w-]+(?:[./][\w-]+)+$/.test(s) && !(s.length === 40 && mixed(s)) &&
  !s.split(/[./]/).some(p => p.length >= 20 && mixed(p) && p.replace(/\D/g, '').length >= 3)
const mixed = (s: string): boolean => /\d/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s) && entropy(s) >= 3.5

/** What looks like a secret in one line of a file. */
export function inLine(line: string): {What: string; Secret: string}[] {
  const found: {What: string; Secret: string}[] = []
  for (const [What, form] of KNOWN) {
    for (const m of line.matchAll(form)) if (m[1] === undefined || !SAMPLE.test(m[1])) found.push({What, Secret: m[1] ?? m[0]})
  }
  for (const [, , value] of line.matchAll(NAMED)) {
    if (found.some(f => f.Secret.includes(value!) || value!.includes(f.Secret)) || SAMPLE.test(value!)) continue
    // Code has names, paths and calls there; a secret is a mix without a structure.
    if (/\d/.test(value!) && /[a-z]/i.test(value!) && !isPath(value!) && entropy(value!) >= 3.5) found.push({What: '密码或密钥', Secret: value!})
  }
  return found
}

/** What the added lines of a patch without context have, by file and line. */
export function inPatch(patch: string): (Omit<Leak, 'Past'>)[] {
  const out: Omit<Leak, 'Past'>[] = []
  let File = ''
  let Line = 0
  let head = false
  let blob = ''
  const lines = patch.split('\n')
  for (const [i, l] of lines.entries()) {
    if (l.startsWith('diff --git ')) {
      head = true
      File = blob = ''
    } else if (head && l.startsWith('index ')) {
      blob = /\.\.([0-9a-f]+)/.exec(l)?.[1] ?? ''
    } else if (head && l.startsWith('+++ ')) {
      File = l === '+++ /dev/null' ? '' : l.slice(4).replace(/^"?b\//, '').replace(/["\t]+$/, '')
      if (FILES.test(basename(File))) out.push({ID: idOf(`file ${File} ${blob}`), File, Line: 1, What: '一般用来放密码的文件', Shown: basename(File)})
    } else if (l.startsWith('@@ ')) {
      head = false
      Line = Number(/\+(\d+)/.exec(l)?.[1] ?? 1)
    } else if (!head && l.startsWith('+')) {
      for (let at = 1; at === 1 || at + OVERLAP < l.length; at += PIECE - OVERLAP) {
        for (const {What, Secret} of inLine(l.slice(at, at + PIECE))) {
          // All private keys begin with the same line.
          const key = What === '私钥'
          out.push({ID: idOf(key ? lines.slice(i, i + 4).join('\n') : Secret), File, Line, What, Shown: key ? Secret : masked(Secret)})
        }
      }
      Line++
    }
  }
  return out
}

const NOT_SECRET = 'notsecret'
const none = (r: {store: Runner['store']}): string[] => r.store.pref<string[]>(NOT_SECRET) ?? []

/** Finds what looks like a secret in the commits of a task, except what the user has said is none. A push to remote also sends commits of the user that are not there yet. */
export async function leaksOf(r: Runner, t: Task, head: string, remote: string): Promise<Leak[]> {
  const form = ['--no-ext-diff', '--no-color', '--no-renames', '--text', '--full-index', '-U0', '--src-prefix=a/', '--dst-prefix=b/']
  const now = inPatch(await git(t.RepoPath, 'diff', ...form, `${t.BaseCommit}...${head}`, '--'))
  const there = remote !== '' && (await git(t.RepoPath, 'for-each-ref', '--count=1', `refs/remotes/${remote}/`)) !== ''
  const range = there ? [head, '--not', `--remotes=${remote}`] : [`${t.BaseCommit}..${head}`]
  // Remerge shows what somebody wrote while solving a conflict.
  const past = inPatch(await git(t.RepoPath, 'log', '-p', '--diff-merges=remerge', '--format=', ...form, ...range, '--'))
  const known = new Set(none(r))
  const out = new Map<string, Leak>()
  for (const [list, Past] of [[now, false], [past, true]] as const) {
    for (const l of list) if (!known.has(l.ID) && !out.has(l.ID)) out.set(l.ID, {...l, Past})
  }
  return [...out.values()].slice(0, maxShown)
}

const LEAKS = (id: number): string => `leaks/${id}`
export const shownLeaks = (d: Daemon, id: number): Leak[] => (d.store.pref<Leak[] | null>(LEAKS(id)) ?? []).filter(l => !none(d).includes(l.ID))

/** Sends t back to the user if it would pass on a secret, for a push to remote. */
export async function stopLeaks(r: Runner, t: Task, head: string, remote = ''): Promise<boolean> {
  const doing = remote === '' ? '合并' : '推送'
  const found = await leaksOf(r, t, head, remote)
  if (found.length === 0 && !r.store.pref(LEAKS(t.ID))) return false
  r.store.setPref(LEAKS(t.ID), found.length > 0 ? found : null)
  if (found.length === 0) return false
  t.State = 'AWAITING_MERGE'
  t.Reason = `改动里有 ${found.length} 处像是密码或密钥，所以没有${doing}：\n` +
    found.slice(0, 10).map(l => `- ${l.File}:${l.Line} ${l.What} ${l.Shown}${l.Past ? '（现在的文件里没有了，但前面的提交里还有，会一起带出去）' : ''}`).join('\n') +
    `\n是真的：退回去让它拿掉${found.some(l => l.Past) ? '；前面的提交里也有的，退回没有用，要取消了重新做，这个密码也该换掉' : ''}。不是：在页面上点“这些不是密码”，再点一次${doing}。`
  return true
}

export const leakRoutes = (d: Daemon): Routes => ({
  'POST /ui/tasks/{id}/notsecret': q => {
    const {IDs} = q.read<{IDs: string[]}>({type: 'object', properties: {IDs: {type: 'array', items: {type: 'string'}}}})
    const shown = shownLeaks(d, q.id)
    if (IDs.length === 0 || IDs.some(i => !shown.some(l => l.ID === i))) throw new Fault('页面不是最新的，刷新后再看一次', 'notWaiting')
    d.store.setPref(NOT_SECRET, [...new Set([...none(d), ...IDs])])
  },
})
