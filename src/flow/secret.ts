import {Fault, wrap} from '../errors.ts'
import {environ, runGroup} from '../proc.ts'
import {within} from '../sync.ts'

/** The name under which the keychain lists every item. The first version of the program uses the same. */
const SERVICE = 'work-agent'
/** What the command ends with for errSecItemNotFound. */
const NOT_FOUND = 'exit status 44'
const ACCOUNT = /^[A-Za-z0-9@._:/-]+$/

/** The keychain of macOS, which keeps passwords and tokens, so that no file has to hold them. Tests replace run. */
export const keychain = {
  there: process.platform === 'darwin',
  /** Executes the security command with input on stdin. Returns undefined if there is no such item. */
  async run(input: string, ...args: string[]): Promise<string | undefined> {
    const r = await runGroup(within(new AbortController().signal, 60_000), {argv: ['/usr/bin/security', ...args], cwd: '/', env: environ(), stdin: input})
    if (r.error) throw r.error
    if (r.exit?.message === NOT_FOUND) return undefined
    if (r.exit) throw new Fault(r.stderr.trim() || r.exit.message)
    return r.stdout
  },
}

function check(name: string): void {
  if (!ACCOUNT.test(name)) throw new Fault(`密钥名称不对: ${JSON.stringify(name)}`)
}

/** Returns the value of the variable env if it is set, else what the keychain has for name, else ''. */
export async function getSecret(env: string, name: string): Promise<string> {
  const given = env === '' ? undefined : process.env[env]
  if (given) return given
  check(name)
  if (!keychain.there) return ''
  try {
    return ((await keychain.run('', 'find-generic-password', '-s', SERVICE, '-a', name, '-w')) ?? '').replace(/\n$/, '')
  } catch (e) {
    throw wrap('读钥匙串失败', e)
  }
}

/** Stores value, or removes the item if value is ''. */
export async function setSecret(name: string, value: string): Promise<void> {
  check(name)
  if (value === '') {
    if (!keychain.there) return
    try {
      await keychain.run('', 'delete-generic-password', '-s', SERVICE, '-a', name)
    } catch (e) {
      throw wrap('钥匙串里的密钥没删掉', e)
    }
    return
  }
  if (!/^[\x20-\x7e]+$/.test(value)) throw new Fault('密钥里有空白或不可见的字符', 'input')
  if (!keychain.there) throw new Fault('这台机器没有 macOS 钥匙串，请改用环境变量', 'input')
  try {
    // Through stdin, because every process can read the arguments of another one. The exit code of -i does not tell
    // whether the command worked, so the value is read back.
    const quoted = `"${value.replace(/[\\"]/g, '\\$&')}"`
    await keychain.run(`add-generic-password -U -s ${SERVICE} -a ${name} -w ${quoted}\n`, '-i')
    if ((await getSecret('', name)) !== value) throw new Fault('写进去的和读出来的不一样')
  } catch (e) {
    throw wrap('没能存进钥匙串', e)
  }
}
