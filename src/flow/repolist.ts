import {existsSync, realpathSync, statSync} from 'node:fs'
import {readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename, dirname, isAbsolute, join, resolve} from 'node:path'
import {attempt, Fault, text} from '../errors.ts'
import type {Routes} from './api.ts'
import {
  bad, change, common, expanded, hardRule, hasEngine, obj, repo, settingsOf, str, strs, type Choices, type CommonChoice, type PlaceChoice,
  type RepoChoice,
} from './choices.ts'
import type {Daemon} from './daemon.ts'
import {oneLine} from './history.ts'
import {JOB, type Job} from './jobs.ts'
import {checkHardRules, checkRepoSettings} from './repofile.ts'
import {isRepo, placeOf, repoPath, repoPlaces, sameDir} from './repos.ts'
import {REVIEW, type CodeReview} from './reviewrun.ts'
import {fold} from './settings.ts'
import {STUDY, type Study} from './study.ts'
import {isFinal} from './types.ts'

const maxRepos = 200
const maxFound = 100
/** How many directories a search opens, and how deep below where it starts a repository may be. */
const maxOpened = 4000
const maxDepth = 3

const listOf = (c: Choices): PlaceChoice[] => c.List ??= []

const entry = (list: readonly PlaceChoice[], name: string): PlaceChoice => {
  const r = list.find(x => x.Name === name)
  if (!r) throw bad(`没有仓库 ${JSON.stringify(name)}`)
  return r
}

/** Checks the directory that the user gives for a repository. */
function repoAt(given: string): string {
  const path = expanded(given)
  if (!isAbsolute(path)) throw bad(`要写完整的路径，从 / 或 ~/ 开始: ${given}`)
  if (!statSync(path, {throwIfNoEntry: false})?.isDirectory()) throw bad(`没有这个文件夹: ${given}`)
  if (!isRepo(path)) throw bad(`这个文件夹不是 git 仓库: ${given}`)
  return resolve(path)
}

/** Throws while something works in a repository, because it knows the repository by its place. */
function checkUnused(d: Daemon, name: string, what: string): void {
  const busy = d.store.listTasks().filter(t => t.Repo === name && !isFinal(t.State))
  if (busy.length > 0) throw bad(`任务 ${busy.map(t => `#${t.ID}`).join('、')} 还没做完，做完或取消以后再${what}`)
  const runs = d.store.listDocs<CodeReview>(REVIEW).some(r => r.Value.State === 'running' && r.Value.Repo === name) ||
    d.store.listDocs<Study>(STUDY).some(s => s.Value.State === 'running' && s.Value.Repo === name)
  if (runs) throw bad(`正在这个仓库里审查或查代码，结束以后再${what}`)
}

/** Puts repositories on the list. One that was on it before gets back its name and settings. */
async function addRepos(d: Daemon, paths: readonly string[]): Promise<{Waits: boolean}> {
  const {cfg} = d.runner
  const wanted = paths.map(repoAt)
  if (wanted.length === 0) throw bad('先选一个仓库')
  return change(d, c => {
    const list = listOf(c)
    // Also the names that the config file has settings for, or old tasks.
    const taken = new Set([...Object.keys(c.Repos), ...Object.keys(cfg.dispatcher.projects), ...d.store.listTasks().map(t => t.Repo)].map(fold))
    for (const path of wanted) {
      const known = list.find(r => sameDir(r.Path, path))
      if (known) {
        known.Out = false
        continue
      }
      const base = basename(path)
      const free = (n: string) => !list.some(r => [r.Name, r.Title].some(x => fold(x) === fold(n))) && !taken.has(fold(n))
      // In the directory for repositories, what is kept under this name was for this one.
      let name = path === resolve(cfg.dispatcher.workspace_root, base) && !list.some(r => fold(r.Name) === fold(base)) ? base : ''
      for (let i = 1; name === ''; i++) {
        const n = i === 1 ? base : `${base}-${i}`
        if (free(n)) name = n
      }
      list.push({Name: name, Path: path, Title: '', Out: false})
    }
    if (list.length > maxRepos) throw bad(`最多 ${maxRepos} 个仓库`)
  })
}

/** Takes a repository off the list or puts it back. Nothing is deleted. */
async function setOut(d: Daemon, name: string, out: boolean): Promise<{Waits: boolean}> {
  if (out) {
    checkUnused(d, name, '移出')
    const jobs = d.store.listDocs<Job>(JOB).filter(j => j.Value.Repo === name && j.Value.On)
    if (jobs.length > 0) throw bad(`定时任务“${jobs.map(j => j.Value.Title).join('”“')}”还在用它，先停掉再移出`)
  }
  return change(d, c => { entry(listOf(c), name).Out = out })
}

/** An empty Path leaves the repository where it is. */
type RepoInput = RepoChoice & {Repo: string; Title: string; Path: string}

async function saveRepo(d: Daemon, {Repo, Title, Path, ...r}: RepoInput): Promise<{Waits: boolean}> {
  const {cfg} = d.runner
  const {name, path: old} = repoPath(cfg, Repo)
  try {
    checkRepoSettings(settingsOf(r))
  } catch (e) {
    throw new Fault(text(e), 'input', e)
  }
  checkEngines(d, r.Engines)
  const said = oneLine(Title, 40)
  const title = said === name ? '' : said
  const path = Path === '' || expanded(Path) === old ? old : repoAt(Path)
  if (path !== old) {
    checkUnused(d, name, '换位置')
    r.Confirmed = false // it may be another repository
  }
  return change(d, c => {
    c.Repos[name] = r
    const list = listOf(c)
    const mine = entry(list, name)
    for (const x of list) {
      if (x === mine) continue
      if (title !== '' && [x.Name, x.Title].some(n => fold(n) === fold(title))) throw bad(`已经有仓库叫“${title}”`)
      if (path !== old && sameDir(x.Path, path)) throw bad(`这个文件夹已经是仓库“${x.Title || x.Name}”`)
    }
    Object.assign(mine, {Path: path, Title: title})
    if (path !== old) d.store.moveTasks(name, path)
  })
}

function checkEngines(d: Daemon, names: readonly string[]): void {
  const unknown = names.find(e => !hasEngine(d, e))
  if (unknown !== undefined) throw bad(`没有引擎 ${JSON.stringify(unknown)}`)
}

async function saveCommon(d: Daemon, q: CommonChoice): Promise<{Waits: boolean}> {
  checkEngines(d, q.Engines)
  try {
    checkHardRules(q.Rules.map(hardRule))
  } catch (e) {
    throw new Fault(text(e), 'input', e)
  }
  return change(d, c => { c.Common = q })
}

export interface Found { Path: string; Used: boolean }

/** The repositories below dir, without looking into one that was found. */
async function below(signal: AbortSignal, dir: string): Promise<string[]> {
  const out: string[] = []
  let level = [dir]
  let opened = 0
  for (let depth = 0; depth < maxDepth && level.length > 0; depth++) {
    const next: string[] = []
    for (const at of level) {
      if (signal.aborted || ++opened > maxOpened || out.length >= maxFound) return out
      const entries = await readdir(at, {withFileTypes: true}).catch(() => []) // one that may not be read
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'vendor') continue
        const path = join(at, e.name)
        if (isRepo(path)) out.push(path)
        else next.push(path)
      }
    }
    level = next
  }
  return out
}

/** The repository of a directory that an agent worked in, '' if there is none. */
function repoOf(cwd: string): string {
  let dir = cwd.split('/.worktrees/', 1)[0]!
  if (!isAbsolute(dir)) return ''
  for (; dirname(dir) !== dir; dir = dirname(dir)) {
    // A file .git is a worktree of a repository somewhere else.
    if (statSync(join(dir, '.git'), {throwIfNoEntry: false})?.isDirectory()) return dir
  }
  return ''
}

/** Repositories that are not on the list: below given, or else where the user keeps them and where agents have worked. */
async function find(d: Daemon, given: string): Promise<Found[]> {
  const {cfg} = d.runner
  const known = repoPlaces(cfg).filter(r => existsSync(r.path)).map(r => realpathSync(r.path))
  const seen = new Set(known)
  const out: Found[] = []
  const add = (path: string, Used: boolean) => {
    const real = realpathSync(path)
    if (seen.has(real) || out.length >= maxFound) return
    seen.add(real)
    out.push({Path: path, Used})
  }
  if (given.trim() !== '') {
    const dir = resolve(expanded(given))
    if (!isAbsolute(expanded(given)) || !statSync(dir, {throwIfNoEntry: false})?.isDirectory()) throw bad(`没有这个文件夹: ${given}`)
    for (const path of isRepo(dir) ? [dir] : await below(d.signal, dir)) add(path, false)
    return out
  }
  const hidden = [tmpdir(), '/tmp', d.home].filter(existsSync).flatMap(p => [p, realpathSync(p)])
  const temporary = hidden.map(path => ({name: '', path, title: '', out: false}))
  for (const cwd of d.agents?.folders() ?? []) {
    const path = repoOf(cwd)
    if (path !== '' && !placeOf(temporary, path)) await attempt(() => add(path, true)) // it may go at any time
  }
  const root = cfg.dispatcher.workspace_root
  if (root !== '') for (const path of (await below(d.signal, root)).sort()) add(path, false)
  return out
}

export const repoListRoutes = (d: Daemon): Routes => ({
  'GET /ui/repos/found': q => find(d, q.query.get('in') ?? ''),
  'POST /ui/repos/add': q => addRepos(d, q.read<{Paths: string[]}>(obj({Paths: strs})).Paths),
  'POST /ui/repos/out': q => {
    const {Repo, Out} = q.read<{Repo: string; Out: boolean}>(obj({Repo: str, Out: {type: 'boolean'}}))
    return setOut(d, Repo, Out)
  },
  'POST /ui/settings/repo': q => saveRepo(d, q.read<RepoInput>(obj({Repo: str, Title: str, Path: str, ...repo}))),
  'POST /ui/settings/common': q => saveCommon(d, q.read<CommonChoice>(obj(common))),
})
