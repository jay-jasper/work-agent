import {spawn, spawnSync} from 'node:child_process'
import {mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {basename, dirname, join, resolve} from 'node:path'
import {isatty} from 'node:tty'
import {parseArgs} from 'node:util'
import {version} from '../package.json'
import {execRun} from './agenttools.ts'
import {loadConfig, type Config} from './config.ts'
import {Fault, text} from './errors.ts'
import {absolutePATH} from './proc.ts'
import {confirmWord, Refusal, type Status, type TextCard} from './flow/api.ts'
import {backup, restore} from './flow/backup.ts'
import {backupPassword} from './flow/care.ts'
import {applyChoices} from './flow/choices.ts'
import {ensureDaemon, stopDaemon, type Client} from './flow/client.ts'
import {watchCrashes} from './flow/crash.ts'
import {readConfigFile, serve} from './flow/daemon.ts'
import type {Check} from './flow/doctor.ts'
import {Reconnecting, serveMCP} from './flow/mcp.ts'
import {diagnose} from './flow/qualify.ts'
import {RUN, runBuiltin} from './connect/builtin.ts'
import {addConnector, Manager, noHost, removeConnector} from './connect/manager.ts'
import {draftRules, repoHere} from './flow/repos.ts'
import {sorted} from './flow/rules.ts'
import {runSetup} from './flow/setup.ts'
import {fallback, listText, logText, plain, statusText, stepText} from './flow/terminal.ts'
import {isFinal, isWaiting} from './flow/types.ts'
import {FROM_PAGE, upgradeNow} from './flow/upgrade.ts'
import {Lines} from './lines.ts'

const flowHome = (): string => resolve(process.env.WORK_AGENT_FLOW_HOME || join(homedir(), '.work-agent', 'flow'))
const isFile = (path: string): boolean => statSync(path, {throwIfNoEntry: false})?.isFile() ?? false

/** The config file that init writes, for those who do not work in the source directory of work-agent. */
const ownConfig = (): string => join(dirname(flowHome()), 'config.yaml')

/** The absolute path of the config file. loadConfig would silently use defaults without one. */
export function flowConfig(given: string): string {
  const named = given || process.env.WORK_AGENT_CONFIG
  const path = resolve(named || 'config/config.yaml')
  if (isFile(path)) return path
  if (!named && isFile(ownConfig())) return ownConfig()
  throw new Fault(`没有配置文件 ${path}。第一次用请运行 work-agent flow init 放仓库的目录，已经有的话用 --config 或环境变量 WORK_AGENT_CONFIG 指定`)
}

/** Writes a first config file. Everything else is set in the workstation. */
export function initConfig(path: string, given: string): void {
  const root = resolve(given)
  if (!statSync(root, {throwIfNoEntry: false})?.isDirectory()) throw new Fault(`没有这个目录: ${root}`)
  mkdirSync(dirname(path), {recursive: true, mode: 0o700})
  try {
    writeFileSync(path, `# 工作站的起步配置，其余的在工作站的“设置”里改。\ndispatcher:\n  workspace_root: ${JSON.stringify(root)}\nstorage:\n  db_path: ${
      JSON.stringify(join(dirname(path), 'data', 'work_agent.db'))}\n`, {mode: 0o600, flag: 'wx'})
  } catch (e) {
    throw (e as NodeJS.ErrnoException).code === 'EEXIST' ? new Fault(`已经有配置文件 ${path}，没有改动`) : e
  }
}

/**
 * Makes the paths in cfg, which came from the file at path, independent of the current directory. The other commands
 * run in the project directory, next to config/. The daemon runs elsewhere.
 */
export function absolutePaths(cfg: Config, path: string): void {
  const root = basename(dirname(path)) === 'config' ? dirname(dirname(path)) : dirname(path)
  const full = (p: string) => (p === '' ? '' : resolve(root, p))
  const {telegram, slack} = cfg.ingest
  cfg.storage.db_path = full(cfg.storage.db_path)
  telegram.session_file = full(telegram.session_file)
  telegram.media_download_dir = full(telegram.media_download_dir)
  slack.cursor_file = full(slack.cursor_file)
}

/** Returns without waiting for the browser. The URL holds a login key, so it must not be logged. */
async function openBrowser(url: string): Promise<void> {
  const [bin, ...args] = {darwin: ['open'], win32: ['rundll32', 'url.dll,FileProtocolHandler']}[process.platform as string] ?? ['xdg-open']
  const child = spawn(bin!, [...args, url], {stdio: 'ignore'})
  child.once('exit', code => {
    if (code) console.error(`[flow] 浏览器命令 ${bin} 失败: exit status ${code}`)
  })
  await new Promise<void>((done, fail) => {
    child.once('spawn', done)
    child.once('error', e => fail(new Fault(`无法运行 ${bin}: ${(e as NodeJS.ErrnoException).code}`)))
  })
}

/** Keeps agents, which have no terminal, from deciding for the user. */
export const mayDecide = (stdinTerminal: boolean, stdoutTerminal: boolean): boolean => stdinTerminal && stdoutTerminal

export type Decider = Pick<Client, 'status' | 'cancel' | 'card' | 'decide'>

const LABELS: Record<string, string> = {
  approve: '批准开工', run_as_one: '批准开工，不拆分', run_split: '批准开工，拆开做', reject: '退回', merge: '合并到本地', push_mr: '推送并建 MR', cancel: '取消任务',
}

/** Shows the card of a task and passes on what the user decides about exactly that content. */
export async function decideHere(
  c: Decider, input: AsyncIterable<Uint8Array>, write: (s: string) => void, id: number, asked: string, why: string,
): Promise<void> {
  if (asked === 'cancel') {
    const {State: state} = (await c.status(id) satisfies Status).Task
    if (!isWaiting(state) && !isFinal(state)) {
      await c.cancel(id)
      write(`任务 #${id} 正在进行。已记下取消的请求：它做完当前这一步就停下并通知你，到时在页面上点“不做了”或再运行 work-agent flow cancel ${id}；点“重试”就继续。\n`)
      if (why !== '') write('原因没有保存，取消时请再写一次。\n')
      return
    }
  }
  const card: TextCard = await c.card(id)
  const action = asked === 'approve' ? (['run_split', 'run_as_one'].find(a => card.Actions.includes(a)) ?? asked) : asked
  const label = LABELS[action] ?? action
  if (!card.Actions.includes(action)) throw new Fault(`任务 #${id} 现在不能${label}。用 work-agent flow open ${id} 打开页面，看可以做什么`)
  write(`${card.Text}\n`)
  if (action === 'run_as_one') write('这个任务很大，评估建议拆分。在这里批准表示不拆分，按一个任务做。\n')
  if (action === 'run_split') write('这个任务会拆开同时做。要按一个任务做，请用页面。\n')
  if (asked === 'approve') write('有问题的话按默认答案开工；要改答案，请用页面。\n')
  if (action === 'reject') write('退回会带着原因继续改，并把返工次数清零。\n')
  const lines = new Lines(input)
  const ask = async (prompt: string): Promise<string> => {
    write(prompt)
    const said = (await lines.next()).line.trim()
    if (said === '') throw new Fault('没有输入，什么都没有改变')
    return said
  }
  let reason = why.trim()
  if (reason !== '') write(`原因：${plain(reason)}\n`)
  else if (action === 'reject') reason = await ask('退回的原因（一行）: ')
  const word = await ask(`要${label}，请输入确认词“${confirmWord(card.Title)}”: `)
  await c.decide(id, card.Digest, action, word, reason, card.CancelRequested)
  write(`已记下：${label}。\n`)
}

/** Prints the checks of each engine and fails if one of them does. */
export async function doctor(
  write: (s: string) => void, names: readonly string[], run: (name: string) => Promise<{version: string; checks: Check[]}>,
): Promise<void> {
  const bad: string[] = []
  for (const name of names) {
    write(`检查引擎 ${plain(name)}，会启动几次真实会话，要几分钟\n`)
    const found = await run(name)
    for (const c of found.checks) write(`${plain(`${c.ok ? '通过' : '未通过'}  ${c.name}${c.detail === '' ? '' : `（${c.detail}）`}`)}\n`)
    write(`${plain(name)} 的版本: ${plain(found.version)}\n`)
    if (found.checks.some(c => !c.ok)) bad.push(name)
  }
  if (bad.length > 0) throw new Fault(`${bad.join('、')} 有检查未通过，对应的角色不能用它`)
}

export function taskNumber(s: string): number {
  const id = /^#?\+?\d+$/.test(s) ? Number(s.replace(/^#/, '')) : 0
  if (id <= 0 || !Number.isSafeInteger(id)) throw new Fault(`任务号 ${JSON.stringify(s)} 无效`)
  return id
}

interface Given {
  args: string[]
  /** The value of an option, '' if it was not given. */
  option: (name: string) => string
  options: (name: string) => string[]
  flag: (name: string) => boolean
}

interface Command {
  /** What follows the name. */
  usage?: string
  short: string
  /** How many arguments it takes. */
  args?: [least: number, most: number]
  options?: Record<string, {type: 'string' | 'boolean'; short?: string; multiple?: boolean; help: string}>
  run: (g: Given) => Promise<void> | void
}

/** The password of an encrypted backup: the one that this computer knows, or else what the user types, which is not shown. failed says that the first one did not open it. */
async function askPassword(failed: boolean): Promise<string> {
  const known = failed ? '' : await backupPassword()
  if (known !== '') return known
  if (failed) print('这个密码打不开它，可能是用以前的密码存的。\n')
  print('备份的密码（不会显示）: ')
  const tty = (mode: string) => spawnSync('stty', [mode], {stdio: ['inherit', 'ignore', 'ignore']})
  tty('-echo')
  try {
    return (await new Lines(process.stdin).next()).line.replace(/\r$/, '')
  } finally {
    tty('echo')
    print('\n')
  }
}

const print = (s: string): void => {
  process.stdout.write(s)
}
const terminal = (): boolean => mayDecide(isatty(0), isatty(1))

/** Connects to the daemon and starts it if necessary. */
async function connectFlow(g: Given): Promise<Client> {
  const c = await ensureDaemon(flowHome(), flowConfig(g.option('config')))
  if (c.notice !== '') console.error(c.notice)
  return c
}

function flowSettings(g: Given): Config {
  const cfg = loadConfig(flowConfig(g.option('config')))
  applyChoices(cfg, flowHome())
  return cfg
}

/** The file with the user's own data. */
function ownData(g: Given): string {
  const path = flowConfig(g.option('config'))
  const cfg = loadConfig(path)
  absolutePaths(cfg, path)
  return cfg.storage.db_path
}

/** Is aborted by Ctrl-C, by a request to end and when the terminal is closed. */
function untilStopped(): AbortSignal {
  const stop = new AbortController()
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => stop.abort())
  return stop.signal
}

/** A command about one task. */
const about = (short: string, run: (c: Client, id: number, g: Given) => Promise<void>, options?: Command['options']): Command => ({
  usage: '<id>', short, args: [1, 1], options,
  run: async g => {
    const id = taskNumber(g.args[0]!)
    return run(await connectFlow(g), id, g)
  },
})

const decision = (action: string, short: string, options?: Command['options']): Command => ({
  usage: '<id>', short: `${short} (asks for a confirm word, needs a terminal)`, args: [1, 1], options,
  run: async g => {
    if (!terminal()) throw new Fault('这个决定只能由用户本人做：请在自己的交互式终端里运行，或者用浏览器页面')
    const id = taskNumber(g.args[0]!)
    await decideHere(await connectFlow(g), process.stdin, print, id, action, g.option('reason'))
  },
})

const why = {reason: {type: 'string', help: 'Why'}} as const

const commands: Record<string, Command> = {
  'flow start': {
    usage: '[request]', short: 'Start a task and return its number at once',
    options: {
      repo: {type: 'string', short: 'r', help: 'Repository: its name in the workstation, an alias or its absolute path (default: the current one)'},
      file: {type: 'string', help: 'Read the request from a file'},
    },
    run: async g => {
      const file = g.option('file')
      const request = `${g.args.join(' ')}${file === '' ? '' : `\n${readFileSync(file, 'utf8')}`}`.trim()
      if (request === '') throw new Fault('请写明需求，或用 --file 指定需求文件')
      const repo = g.option('repo') || repoHere(flowSettings(g), process.cwd())
      const t = await (await connectFlow(g)).start(repo, request)
      print(`任务 #${t.ID} 已发起（仓库 ${plain(t.RepoTitle || t.Repo)}）。需要你决定时会通知你并打开浏览器页面，做完时也会通知你。\n`)
      if (t.Reason !== '') print(`注意：${plain(t.Reason)}\n`)
    },
  },
  'flow status': about('Show the state of a task', async (c, id) => print(statusText(await c.status(id)))),
  'flow list': {
    short: 'List all tasks',
    run: async g => {
      const tasks = await (await connectFlow(g)).list()
      print(tasks.length === 0 ? '还没有任务。\n' : listText(tasks))
    },
  },
  'flow ui': {
    short: 'Open the workstation in the browser',
    run: async g => {
      await (await connectFlow(g)).open()
      print('已请求浏览器打开工作站。\n')
    },
  },
  'flow open': about('Open a waiting task in the workstation', async (c, id) => {
    const s = await c.status(id)
    await c.requestDecision(id)
    print(`已请求浏览器打开。${fallback(id, s.Task.State)}\n`)
  }),
  'flow approve': decision('approve', 'Approve the start of a task'),
  'flow reject': decision('reject', 'Send a finished result back', why),
  'flow merge': decision('merge', 'Merge a finished task into the local base branch'),
  'flow cancel': decision('cancel', 'Cancel a task', why),
  'flow log': about('List the steps of a task, or print the output of one', async (c, id, g) => {
    const step = g.option('step')
    if (step === '') return print(logText(await c.log(id)))
    if (!/^\d{1,9}$/.test(step)) throw new Fault(`步骤号 ${JSON.stringify(step)} 无效`)
    print(stepText(await c.logStep(id, Number(step))))
  }, {step: {type: 'string', help: 'Print the output of this step'}}),
  'flow daemon': {
    short: 'Run the daemon in the foreground (other commands start it by themselves)',
    run: async g => {
      const say = console.error
      console.error = (...all: unknown[]) => say(new Date().toISOString(), ...all)
      const path = flowConfig(g.option('config'))
      const file = readConfigFile(path) // before loading it, so that a change in between is noticed
      const cfg = loadConfig(path)
      absolutePaths(cfg, path)
      watchCrashes(flowHome())
      await serve(untilStopped(), cfg, file, flowHome(), openBrowser)
    },
  },
  'flow doctor': {
    usage: '[engine]', args: [0, 1],
    short: 'Check in a toy repository that an engine keeps to its limits (uses the network, takes minutes; default: all engines in use)',
    run: async g => {
      const cfg = flowSettings(g)
      const signal = untilStopped()
      const names = g.args.length > 0 ? g.args : sorted(new Set(Object.values(cfg.flow.engines)))
      await doctor(print, names, name => diagnose(signal, cfg, flowHome(), name, what => console.error(`  … ${what}`)))
    },
  },
  'flow init': {
    usage: '[directory with your repositories]', short: 'Set up the workstation on this computer and open it', args: [0, 1],
    run: async g => {
      const path = ownConfig()
      initConfig(path, g.args[0] ?? '.')
      print(`写好了 ${path}。接下来在打开的页面里看“设置 / 准备情况”，一项一项弄好。\n`)
      await (await connectFlow(g)).open()
    },
  },
  'flow backup': {
    short: 'Write a zip with all data of the workstation',
    run: async g => {
      const path = await backup(untilStopped(), flowHome(), ownData(g), new Date())
      print(`存到了 ${path}。里面有聊天原文，放到别处前想一想。\n`)
    },
  },
  'flow restore': {
    usage: '<backup.zip>', args: [1, 1],
    short: 'Replace the data of the workstation with a backup; the present data is moved aside (needs a terminal)',
    run: async g => {
      if (!terminal()) throw new Fault('恢复会换掉现在的数据，只能由用户本人在交互式终端里运行')
      const aside = await restore(untilStopped(), flowHome(), ownData(g), g.args[0]!, new Date(), askPassword)
      print(`恢复好了。原来的数据在 ${aside}，确认没问题后可以自己删。\n`)
    },
  },
  'flow upgrade': {
    usage: '<program>', args: [1, 1],
    short: 'Back up, put another build in the place of this program and start it; the old one comes back if that fails (needs a terminal)',
    run: async g => {
      // Keeps an agent from doing it by mistake, which has no terminal; it is no protection.
      const fromPage = process.env[FROM_PAGE] === '1'
      if (!terminal() && !fromPage) throw new Fault('换版本只能由用户本人在交互式终端里运行，或者在工作站的“设置 / 数据和备份”里点')
      delete process.env[FROM_PAGE]
      print(`${await upgradeNow(untilStopped(), {home: flowHome(), config: flowConfig(g.option('config')), db: ownData(g), file: g.args[0]!}, fromPage)}\n`)
    },
  },
  'flow stop': {
    short: 'Stop the daemon',
    options: {force: {type: 'boolean', help: 'Stop even if a task is working; its work resumes at the next start'}},
    run: async g => {
      try {
        print(await stopDaemon(flowHome(), g.flag('force')) ? 'daemon 已停止。没做完的任务会在下次启动时继续。\n' : 'daemon 没有在运行。\n')
      } catch (e) {
        throw e instanceof Refusal && e.status === 409 ? new Fault(`${text(e)}。要马上停就加 --force，没做完的工作会在下次启动时继续`) : e
      }
    },
  },
  'flow connector list': {
    short: 'List the chat connectors',
    run: () => {
      const m = new Manager(flowHome(), noHost, new AbortController().signal)
      for (const c of m.all.values()) print(plain(`${c.name.padEnd(20)}${c.manifest.title}${c.own ? '（自己加的）' : ''}\n`))
      for (const why of m.broken.values()) print(plain(`${why}\n`))
    },
  },
  'flow connector add': {
    usage: '<directory>', short: 'Add a chat connector that somebody else wrote, or replace it with a new version', args: [1, 1],
    run: g => {
      const {name, title} = addConnector(flowHome(), resolve(g.args[0]!))
      print(plain(`加好了 ${title}（${name}）。它是一个程序，启用后能做你自己能做的任何事，只用你信得过的。\n到工作站的“设置 / 聊天软件”里填好并启用。\n`))
    },
  },
  'flow connector remove': {
    usage: '<name>', short: 'Remove a connector that was added; the messages stay', args: [1, 1],
    run: g => {
      removeConnector(flowHome(), g.args[0]!)
      print('删掉了。密钥和登录要在工作站的“设置 / 聊天软件”里先用“忘掉登录”清掉，没清的话再加回来就能清。\n')
    },
  },
  'flow rules draft': {
    usage: '<repo>', short: 'Print a draft of hard_rules based on directory names, without changing any file', args: [1, 1],
    run: g => print(plain(draftRules(flowSettings(g), g.args[0]!))),
  },
  mcp: {
    short: 'Serve the flow tools to agents over stdio (with --flow)',
    options: {flow: {type: 'boolean', help: 'Serve only the flow tools (start, status, list, feedback, cancel, request decision)'}},
    run: async g => {
      if (!g.flag('flow')) throw new Fault('要加 --flow，这一版只有任务的工具')
      process.stdout.on('error', () => process.exit(0)) // the agent has gone
      await serveMCP(new AbortController().signal, process.stdin, print, new Reconnecting(() => connectFlow(g)))
    },
  },
  setup: {
    short: 'Register the flow MCP server (work-agent-flow) in the agent tools you choose',
    options: {
      entry: {type: 'string', multiple: true, help: 'Only this tool (claude, codex, agy, grok, cursor); repeatable'},
      yes: {type: 'boolean', help: 'Do not ask before installing'},
    },
    run: g => runSetup({
      home: homedir(), bin: process.execPath, config: flowConfig(g.option('config')), look: name => Bun.which(name), run: execRun,
      entries: g.options('entry'), yes: g.flag('yes'), input: process.stdin, write: print,
    }),
  },
  version: {short: 'Print the version', run: () => print(`work-agent ${version}\n`)},
}

const GLOBAL = {
  config: {type: 'string', short: 'c', help: 'Path to config.yaml'}, help: {type: 'boolean', short: 'h', help: 'Show this help'},
} as const

/** The help for the commands whose names begin with prefix. */
function help(prefix: string): string {
  const named = Object.entries(commands).filter(([name]) => prefix === '' || name === prefix || name.startsWith(`${prefix} `))
  const one = named.length === 1 && named[0]![0] === prefix ? named[0]![1] : undefined
  const table = (rows: [string, string][]) => rows.map(([a, b]) => `  ${a.padEnd(Math.max(...rows.map(r => r[0].length)))}  ${b}\n`).join('')
  const options = Object.entries({...one?.options, ...GLOBAL} as NonNullable<Command['options']>)
    .map(([name, o]): [string, string] => [`${o.short ? `-${o.short}, ` : '    '}--${name}${o.type === 'string' ? ' <value>' : ''}`, o.help])
  if (one) return `${one.short}\n\nUsage:\n  work-agent ${prefix}${one.usage ? ` ${one.usage}` : ''} [flags]\n\nFlags:\n${table(options)}`
  return `work-agent ${version}: takes coding tasks through assessment, approval, implementation, tests and review\n\n` +
    `Usage:\n  work-agent <command> [flags]\n\nCommands:\n${table(named.map(([name, c]) => [`${name}${c.usage ? ` ${c.usage}`
      : ''}`, c.short]))}\nFlags:\n${table(options)}`
}

async function main(argv: string[]): Promise<void> {
  const all = {...GLOBAL, ...Object.fromEntries(Object.values(commands).flatMap(c => Object.entries(c.options ?? {})))}
  // First only to find the command, whose own options are then checked.
  const {positionals} = parseArgs({args: argv, options: all, allowPositionals: true, strict: false})
  const size = [3, 2, 1].find(n => Object.hasOwn(commands, positionals.slice(0, n).join(' '))) ?? 0
  const name = positionals.slice(0, size).join(' ')
  const command = commands[name]
  if (!command) {
    if (argv.includes('--version')) return print(`work-agent ${version}\n`)
    const words = positionals.filter(p => p !== 'help')
    const group = words.join(' ')
    const known = Object.keys(commands).some(c => c === group || c.startsWith(`${group} `))
    if (group !== '' && !known) throw new Fault(`没有命令 ${JSON.stringify(group)}。看 work-agent --help`)
    return print(help(group))
  }
  const {values, positionals: given} = parseArgs({args: argv, options: {...GLOBAL, ...command.options}, allowPositionals: true, strict: true})
  if (values.help) return print(help(name))
  const args = given.slice(size)
  const [least, most] = command.args ?? (command.usage ? [0, Infinity] : [0, 0])
  if (args.length < least || args.length > most) throw new Fault(`参数的数量不对。用法: work-agent ${name}${command.usage ? ` ${command.usage}` : ''}`)
  const found = values as Record<string, string | boolean | string[] | undefined>
  await command.run({
    args, option: n => (typeof found[n] === 'string' ? found[n] : ''), options: n => (Array.isArray(found[n]) ? found[n] : []),
    flag: n => found[n] === true,
  })
}

if (import.meta.main && process.argv[2] === RUN) await runBuiltin(process.argv[3] ?? '')
else if (import.meta.main) {
  let code = 0
  absolutePATH()
  try {
    await main(process.argv.slice(2))
  } catch (e) {
    // Errors carry text of agents and repositories.
    process.stderr.write(`Error: ${plain(text(e))}\n`)
    code = 1
  }
  await new Promise(done => process.stdout.write('', done)) // exit would cut off what a pipe has not taken yet
  process.exit(code)
}
