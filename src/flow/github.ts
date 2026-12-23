import {Fault, text} from '../errors.ts'
import {runGroup} from '../proc.ts'
import {within} from '../sync.ts'
import {cleanEnv} from './engine.ts'

/** Runs gh, which has a login of its own. Tests replace it. */
export const github = {
  run: async (signal: AbortSignal, dir: string, args: string[]): Promise<string> => {
    const ran = await runGroup(within(signal, 60_000), {argv: ['gh', ...args], cwd: dir, env: cleanEnv('')})
    const problem = ran.error ?? ran.exit
    if (problem) throw new Fault(`gh ${args.slice(0, 2).join(' ')}: ${text(problem)} ${ran.stderr.trim().slice(-300)}`)
    return ran.stdout
  },
}

const PULL = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/

/** Asks GitHub for a pull request of a branch that was pushed, and returns its address. There may be one already. */
export async function pullRequest(signal: AbortSignal, dir: string, q: {path: string; branch: string; base: string; title: string}): Promise<string> {
  let said: string
  try {
    said = await github.run(signal, dir, ['pr', 'create', '-R', q.path, `--head=${q.branch}`, `--base=${q.base}`, `--title=${q.title}`, '--body='])
  } catch (e) {
    if (!text(e).includes('already exists')) throw e
    said = text(e)
  }
  const url = PULL.exec(said)?.[0]
  if (url === undefined) throw new Fault(`gh 没有给出合并请求的网址: ${said.trim().slice(-300)}`)
  return url
}
