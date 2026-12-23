import {Fault, wrap} from '../errors.ts'
import {decode, type Schema} from '../schema.ts'

export interface Field {
  key: string
  label: string
  /** switch is '1' or ''. */
  kind: 'text' | 'secret' | 'number' | 'choice' | 'switch'
  help: string
  placeholder: string
  optional: boolean
  /** Of a choice: value and what the user sees. */
  options: Record<string, string>
  default: string
  /** The address of the user's own server. Secrets are for that server only. */
  server: boolean
  /** Another value is another account, of which nothing is read yet. */
  account: boolean
}

/** What connector.json says. */
export interface Manifest {
  /** That of its directory, and the platform of its messages. */
  name: string
  title: string
  /** What can arrive: messages to the user's own account, all in groups that a bot is in, only what is said to a bot, or that but only over an address on the internet. */
  group: 'own' | 'group' | 'bot' | 'public' | 'other'
  about: string
  /** What can happen to the user. They have to agree first. */
  risk: string
  /** How to get what the fields ask for, step by step. */
  help: string[]
  docs: string
  /** In whose name it can send what the user writes, '' if it cannot. */
  sends: '' | 'user' | 'bot'
  /** It can download the files in messages. */
  files: boolean
  fields: Field[]
  /** The program, for one that is not main.ts. */
  run: string[]
}

export const GROUPS = {
  own: '收到你本人的消息', group: '收到机器人所在群的消息', bot: '只收到发给机器人的消息', public: '只收到发给机器人的，还要公网地址', other: '邮件和短信',
} as const

const str: Schema = {type: 'string'}
const strs: Schema = {type: 'array', items: str}
const bool: Schema = {type: 'boolean'}
const manifest: Schema = {type: 'object', properties: {
  name: str, title: str, group: {type: 'string', enum: Object.keys(GROUPS), default: 'other'}, about: str, risk: str, help: strs, docs: str, run: strs,
  sends: {type: 'string', enum: ['', 'user', 'bot'], default: ''}, files: bool,
  fields: {type: 'array', items: {type: 'object', properties: {
    key: str, label: str, kind: {type: 'string', enum: ['text', 'secret', 'number', 'choice', 'switch'], default: 'text'}, help: str, placeholder: str,
    optional: bool, options: {type: 'object', additionalProperties: str}, default: str, server: bool, account: bool,
  }}},
}}

export const NAME = /^[a-z][a-z0-9-]{0,30}$/

/** Reads the connector.json of the connector called name. */
export function readManifest(name: string, text: string): Manifest {
  try {
    const m = decode<Manifest>(manifest, JSON.parse(text))
    if (m.name !== name || !NAME.test(name)) throw new Fault(`name 要和文件夹的名字一样，由小写字母、数字和横线组成: ${JSON.stringify(m.name)}`)
    if (m.title === '') throw new Fault('没有 title')
    if (m.docs !== '' && !m.docs.startsWith('https://')) throw new Fault('docs 要以 https:// 开头')
    const keys = m.fields.map(f => f.key)
    for (const f of m.fields) {
      if (!/^[a-z][a-z0-9_]{0,30}$/.test(f.key) || f.label === '') throw new Fault(`字段 ${JSON.stringify(f.key)} 的 key 或 label 不对`)
      if (f.kind === 'choice' && !Object.hasOwn(f.options, f.default)) throw new Fault(`字段 ${f.key} 的默认值不在 options 里`)
    }
    if (m.fields.some(f => f.server && f.optional && f.default === '')) throw new Fault('服务器地址要么必填，要么有默认值')
    if (new Set(keys).size < keys.length || m.fields.filter(f => f.server).length > 1) throw new Fault('字段重复')
    return m
  } catch (e) {
    throw wrap(`连接器 ${name} 的 connector.json 不对`, e)
  }
}
