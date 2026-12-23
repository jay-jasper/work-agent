import {attempt, Fault, text} from '../errors.ts'
import {environ, runGroup} from '../proc.ts'
import type {Routes} from './api.ts'
import {sourceChoices, STEPS} from './choices.ts'
import type {Daemon} from './daemon.ts'
import {collecting} from './connectors.ts'
import {noDesk} from './desk.ts'
import type {Check} from './doctor.ts'
import {oneLine} from './history.ts'
import {jiraToken, jiraURL} from './jira.ts'
import {diagnose} from './qualify.ts'
import {isRepo, repoDir, repoNames, repoTitle} from './repos.ts'
import {sorted} from './rules.ts'
import {freeAt, room, sizeText} from './space.ts'
import {plain} from './terminal.ts'
import {gitLine} from './workspace.ts'

/** Something that the workstation needs, or could use, on this computer. Part is of the settings page, where it can be changed. */
interface ReadyItem { Name: string; Detail: string; OK: boolean; Optional: boolean; Part: string }

async function ready(d: Daemon): Promise<ReadyItem[]> {
  const out: ReadyItem[] = []
  const add = (Name: string, Part: string, Optional: boolean, Detail: string, OK: boolean) => out.push({Name, Detail, OK, Optional, Part})
  const {cfg} = d.runner
  const git = await runGroup(d.signal, {argv: ['git', '--version'], cwd: '/', env: environ()})
  const broken = git.error ?? git.exit
  add('git', '', false, git.stdout.trim() || (broken ? text(broken) : ''), !broken)

  let names = repoNames(cfg)
  const titleOf = (n: string) => repoTitle(cfg, n)
  add('仓库', 'repos', false, names.length > 0 ? `名单里有 ${names.length} 个` : '名单还是空的，加一个 agent 才有地方干活', names.length > 0)
  const lost = names.filter(n => !isRepo(repoDir(cfg, n)))
  if (lost.length > 0) add('仓库的位置', 'repos', true, `${lost.map(titleOf).join('、')} 的文件夹不在了，重新指一下，或者移出名单`, false)
  names = names.filter(n => !lost.includes(n))

  // Git takes the name for a commit from the repository or from the user's own settings.
  const set = (n: string, key: string) => gitLine(repoDir(cfg, n), 'config', '--get', key).then(v => v !== '', () => false)
  const named = await Promise.all(names.map(async n => (await set(n, 'user.name')) && (await set(n, 'user.email'))))
  const nameless = names.filter((_, i) => !named[i])
  add('提交用的名字和邮箱', '', nameless.length < names.length,
    nameless.length === 0 ? '每个仓库都有' : `${nameless.map(titleOf).join('、')} 里没有，agent 没法提交。在终端运行 git config --global user.name 和 user.email`, nameless.length === 0)

  const projects = await Promise.all(names.map(async n => ({name: n, p: await d.runner.project(n)})))
  const tested = projects.filter(x => x.p.test_commands.length > 0)
  add('测试命令', 'repos', false,
    tested.length === 0 ? '还没有一个仓库填了测试命令，agent 写的代码没法验收' : `${tested.map(x => titleOf(x.name)).join('、')} 有`, tested.length > 0)
  // Without the user's word a task still runs, always as a high risk one.
  const unread = tested.filter(x => !x.p.hard_rules_confirmed && x.p.hard_rules.length > 0).map(x => titleOf(x.name))
  add('风险规则', 'repos', true, unread.length === 0 ? '都确认过' : `${unread.join('、')} 的规则你还没确认，任务照样能做，但一律按高风险走`, unread.length === 0)

  const writes = new Map<string, boolean>() // by engine
  for (const s of STEPS) {
    const name = cfg.flow.engines[s.Role] || 'claude'
    writes.set(name, writes.get(name) || s.Kind === 'write')
  }
  for (const name of sorted(writes.keys())) {
    const unfitFor = (write: boolean) => attempt(() => d.runner.qualified?.(name, write))
    const unfit = (await unfitFor(false)) ?? (writes.get(name) ? await unfitFor(true) : undefined)
    add(`引擎 ${name}`, 'work', false, unfit === undefined ? '可以用' : text(unfit).split('\n', 1)[0]!, unfit === undefined)
  }
  const free = freeAt(d.home)
  add('磁盘空间', 'data', true, free === Infinity ? '看不到还剩多少' : `还剩 ${sizeText(free)}${free < room.warn ? '，腾出一些' : ''}`, free >= room.warn)
  add('个人数据', '', false, d.desk ? '待办、消息、笔记都能用' : text(noDesk()), d.desk !== undefined)
  const chats = collecting(d)
  const on = chats.On ? chats.Sources.filter(s => s.State === 'on').map(s => s.Title) : []
  add('聊天软件', 'chat', true, on.length > 0 ? `在收 ${on.join('、')}` : '接上以后，提到你的消息会进收件箱', on.length > 0)
  const jira = jiraURL(cfg) !== '' && jiraToken(cfg) !== ''
  add('Jira', 'sources', true, jira ? '已接上' : '接上以后，分给你的单子会进收件箱', jira)
  const calendars = sourceChoices(d).Calendars.length
  add('日历', 'sources', true, calendars > 0 ? `${calendars} 个` : '接上以后，今天的会显示在“今天”和早报里', calendars > 0)
  return out
}

/** Runs the doctor in the background. It starts real sessions, so only the user may ask for it. */
function checkEngine(d: Daemon, name: string): void {
  if (!Object.hasOwn(d.runner.engines, name)) throw new Fault(`没有引擎 ${JSON.stringify(name)}`, 'input')
  if (d.checks.has(name)) throw new Fault('它正在检查', 'input')
  d.checks.set(name, '正在开始')
  d.work.go(async () => {
    const checks: Check[] = [] // has what was found also when the end fails
    const failed = await attempt(() => diagnose(d.signal, d.runner.cfg, d.home, name, what => d.checks.set(name, what), checks))
    d.checks.delete(name)
    if (d.signal.aborted) return
    const lines = checks.filter(c => !c.ok).map(c => `- ${oneLine(plain(`${c.name} ${c.detail}`), 120)}`)
    let title = lines.length > 0 ? `引擎 ${name}：${lines.length} 项没通过` : `引擎 ${name}：检查通过`
    if (failed !== undefined) {
      title = `引擎 ${name}：没检查完`
      lines.push(text(failed))
    }
    if (lines.length > 0) console.error(`[flow] ${title}\n${lines.join('\n')}`)
    d.put({Key: `engine|${name}|${Date.now()}`, Kind: 'engine', Title: title, Body: lines.join('\n'), Link: '#settings/work', TaskID: 0})
    await d.tell(0, title)
  })
}

export const readyRoutes = (d: Daemon): Routes => ({
  'GET /ui/ready': () => ready(d),
  'POST /ui/engines/check': q => checkEngine(d, q.read<{Name: string}>({type: 'object', properties: {Name: {type: 'string'}}}).Name),
})
