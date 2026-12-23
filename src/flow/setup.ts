import {statSync} from 'node:fs'
import {join} from 'node:path'
import {agentTools, checkBinary, oldServers, oldServerWarning, plan, register, shell, toolConfig, type Run, type Server} from '../agenttools.ts'
import {Fault, text} from '../errors.ts'
import {Lines} from '../lines.ts'
import {plain} from './terminal.ts'

/** An agent tool the flow server can be registered in. oldServer: the old work-agent server is registered there. */
export interface Entry { name: string; display: string; detected: boolean; oldServer: boolean }

/** Finds a program on PATH. */
export type Look = (name: string) => string | null

function flowServer(configPath: string): Server {
  const home = process.env.WORK_AGENT_FLOW_HOME
  const env = [`WORK_AGENT_CONFIG=${configPath}`, ...(home ? [`WORK_AGENT_FLOW_HOME=${home}`] : [])]
  return {name: 'work-agent-flow', args: ['mcp', '--flow'], env}
}

/** Finds the tools by their CLI on PATH, Cursor by its directory. */
export const detectEntries = (home: string, look: Look): Entry[] => agentTools.map(({name, display}) => ({
  name, display, oldServer: oldServers(name, home).length > 0,
  detected: name === 'cursor' ? (statSync(join(home, '.cursor'), {throwIfNoEntry: false})?.isDirectory() ?? false) : look(name) !== null,
}))

/** Registers the flow server in one tool, replacing an earlier registration of itself. */
export const installEntry = (name: string, bin: string, configPath: string, home: string, run: Run): Promise<void> =>
  register(name, bin, home, flowServer(configPath), run)

export interface SetupOptions {
  home: string
  bin: string
  config: string
  look: Look
  run: Run
  /** Only these; empty means every detected tool. */
  entries: readonly string[]
  /** Do not ask. */
  yes: boolean
  input: AsyncIterable<Uint8Array>
  write: (s: string) => void
}

/** Shows what it would do for each tool and asks once per tool, default no. */
export async function runSetup(o: SetupOptions): Promise<void> {
  checkBinary(o.bin)
  const all = detectEntries(o.home, o.look)
  const named = o.entries.map(name => {
    const e = all.find(x => x.name === name)
    if (!e) throw new Fault(`不认识的入口 ${JSON.stringify(name)}（可选 claude、codex、agy、grok、cursor）`)
    if (!e.detected) throw new Fault(`没有检测到 ${e.display}`)
    return e
  })
  const chosen = o.entries.length > 0 ? named : all.filter(e => e.detected)
  if (chosen.length === 0) return o.write('没有检测到可安装的工具（claude、codex、agy、grok、cursor）。\n')
  const lines = new Lines(o.input)
  const srv = flowServer(o.config)
  const failed: string[] = []
  for (const {name, display} of chosen) {
    o.write(`\n${display} (${name})\n`)
    if (name === 'cursor') o.write(`  将写入 ${toolConfig(name, o.home)} 的 mcpServers.${srv.name}（先备份）\n`)
    for (const c of plan(name, o.bin, o.home, srv)) o.write(`  将执行: ${shell(name, c)}\n`)
    const old = oldServers(name, o.home)
    if (old.length > 0) o.write(oldServerWarning(name, o.home, old))
    if (!o.yes) {
      o.write('  安装？[y/N] ')
      if (!['y', 'yes'].includes((await lines.next()).line.trim().toLowerCase())) {
        o.write('  跳过。\n')
        continue
      }
    }
    try {
      await installEntry(name, o.bin, o.config, o.home, o.run)
      o.write('  已安装，重启该工具后生效。\n')
    } catch (e) {
      o.write(`  失败: ${plain(text(e))}\n`)
      failed.push(name)
    }
  }
  if (failed.length > 0) throw new Fault(`这些工具没有装好: ${failed.join('、')}`)
}
