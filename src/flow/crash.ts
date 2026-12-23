import {readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {groups, killGroup} from '../proc.ts'
import type {Daemon} from './daemon.ts'

/** What the daemon ends with after an error that nothing caught. */
const CRASHED = 70
const VARIABLE = 'WORK_AGENT_CRASHED'
const causePath = (home: string): string => join(home, 'crash.txt')
const groupsPath = (home: string): string => join(home, 'groups')
const maxStarts = 3

/**
 * Runs its arguments and, after a crash, runs them again: when they end with CRASHED or by a signal that nobody sends
 * to stop a program. It first ends what the crashed daemon had started, which would go on writing in the worktrees.
 */
export const KEEPER = `
n=0
while :; do
  began=$(date +%s)
  "$@"
  code=$?
  case $code in 130|143) exit $code;; esac
  if [ $code -ne ${CRASHED} ] && [ $code -le 128 ]; then exit $code; fi
  for p in $(cat groups 2>/dev/null); do kill -s KILL -- "-$p" 2>/dev/null; done
  if [ $(($(date +%s) - began)) -gt 600 ]; then n=0; fi
  n=$((n + 1))
  if [ $n -gt ${maxStarts} ]; then exit $code; fi
  export ${VARIABLE}="$n $code"
  sleep 1
done`

/** Ends what the daemon of home has started. */
export function endLeft(home: string): void {
  let list = ''
  try {
    list = readFileSync(groupsPath(home), 'utf8')
  } catch {
    return // it has started nothing
  }
  for (const p of list.split('\n')) if (/^[1-9]\d+$/.test(p)) killGroup(Number(p), 'SIGKILL')
}

/** Keeps the list for KEEPER, and has an error that nothing caught end the program, so that KEEPER starts it again. */
export function watchCrashes(home: string): void {
  groups.changed = () => {
    try {
      writeFileSync(groupsPath(home), [...groups.running].join('\n'), {mode: 0o600})
    } catch {
      // Only a crash would need it.
    }
  }
  for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
    process.on(event, (e: unknown) => {
      const said = e instanceof Error ? (e.stack ?? e.message) : String(e)
      try {
        console.error(`[flow] 没接住的错误，daemon 退出: ${said}`)
        writeFileSync(causePath(home), said.slice(0, 4000), {mode: 0o600})
      } finally {
        for (const p of groups.running) killGroup(p, 'SIGKILL')
        process.exit(CRASHED)
      }
    })
  }
}

/** Tells the user when this daemon was started after a crash. */
export async function tellCrash(d: Daemon): Promise<void> {
  const given = process.env[VARIABLE]
  delete process.env[VARIABLE] // or every program that is started from here gets it
  if (!given) return
  const [n, code] = given.split(' ').map(Number)
  let cause = ''
  try {
    cause = readFileSync(causePath(d.home), 'utf8')
    rmSync(causePath(d.home))
  } catch {
    // It was ended from outside.
  }
  const last = n === maxStarts ? '已经连着第 3 次了，再出错就不会自己重启，要在终端运行 work-agent flow ui。' : ''
  d.put({
    Key: `care|crash|${Date.now()}`, Kind: 'care', Title: '工作站出错退出过，已经自己重启', Link: '', TaskID: 0,
    Body: `没做完的任务从停下的那一步重新开始，数据没有丢。${last}\n\n${cause || `它被系统结束了（退出码 ${code}），常见的原因是内存不够。`}\n\n完整的记录在 ${join(d.home, 'daemon.log')}`,
  })
  await d.tell(0, `工作站出错退出过，已经自己重启。${last}`)
}
