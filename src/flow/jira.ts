import type {Config} from '../config.ts'
import {Fault, text, wrap} from '../errors.ts'
import type {Schema} from '../schema.ts'
import {within} from '../sync.ts'
import {readAny} from './api.ts'
import {ask, read} from './calendar.ts'

// What the config file does not say can be in the environment.

const env = (...names: string[]): string => names.map(n => process.env[n]).find(v => v) ?? ''

export const jiraURL = (cfg: Config): string => cfg.jira.base_url || env('JIRA_URL', 'JIRA_BASE_URL')
export const jiraEmail = (cfg: Config): string => cfg.jira.email || env('JIRA_EMAIL')

/** The token for the server at jiraURL. That of the environment is for the server that the environment names, if it names one. */
export function jiraToken(cfg: Config): string {
  const meant = env('JIRA_URL', 'JIRA_BASE_URL')
  return cfg.jira.api_token || (meant && !sameServer(meant, jiraURL(cfg)) ? '' : env('JIRA_API_TOKEN', 'JIRA_TOKEN'))
}

const serverOf = (address: string): string => (/^https?:\/\/[^/]/i.test(address) && URL.canParse(address) ? new URL(address).host : '')
export const sameServer = (a: string, b: string): boolean => serverOf(a) === serverOf(b)

/**
 * The host and port that requests to address go to, '' if it is no address. The keychain has it in the name of a token,
 * where the version in Go keeps the case and the port as the user wrote them.
 */
export function hostOf(address: string): string {
  const host = serverOf(address)
  const written = /^\w+:\/\/(?:[^/?#]*@)?([^/?#]*)/.exec(address)?.[1] ?? ''
  return host !== '' && [host, `${host}:443`].includes(written.toLowerCase()) ? written : host
}

/** The query for what the user still has to do. */
export const MINE = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC'
/** Bytes. */
const maxAnswer = 10 << 20

/** Due is like 2006-01-02. What Jira does not say is ''. */
export interface Issue { Key: string; Title: string; Status: string; Priority: string; Kind: string; Due: string; URL: string }

const str: Schema = {type: 'string'}
const obj = (properties: Record<string, Schema>): Schema => ({type: 'object', properties})
const named = obj({Name: str})
const answer = obj({
  Issues: {type: 'array', items: obj({Key: str, Fields: obj({Summary: str, Status: named, Priority: named, Issuetype: named, Duedate: str})})},
  IsLast: {type: 'boolean', default: true}, // Jira Cloud
  Total: {type: 'integer'}, // Jira Data Center
})
interface Named { Name: string }
interface Answer {
  Issues: {Key: string; Fields: {Summary: string; Status: Named; Priority: Named; Issuetype: Named; Duedate: string}}[]
  IsLast: boolean
  Total: number
}

/** Returns up to 100 issues that match the query. more says that there are others. */
export async function search(outer: AbortSignal, cfg: Config, jql: string): Promise<{issues: Issue[]; more: boolean}> {
  const base = jiraURL(cfg).replace(/\/+$/, '')
  if (hostOf(base) === '') throw new Fault('Jira 地址不对')
  const query = new URLSearchParams({jql: jql.trim() || MINE, fields: 'summary,status,priority,issuetype,duedate', maxResults: '100'})
  const [email, token] = [jiraEmail(cfg), jiraToken(cfg)]
  const Authorization = email ? `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` : `Bearer ${token}`
  // Jira Cloud has removed the old search, and Data Center does not have the new one.
  const paths = ['/rest/api/3/search/jql', '/rest/api/2/search']
  if (!new URL(base).hostname.endsWith('.atlassian.net')) paths.reverse()
  const get = async (path: string) => {
    const signal = within(outer, 30_000)
    const res = await ask(signal, `${base}${path}?${query}`, {Authorization, Accept: 'application/json'})
      .catch((e: unknown) => { throw wrap('连不上 Jira', e) })
    return {code: res.status, status: `${res.status} ${res.statusText}`.trim(), body: (await read(signal, res, maxAnswer)).toString()}
  }
  let got = await get(paths[0]!)
  if (got.code === 404 || got.code === 410) got = await get(paths[1]!)
  const {code, status, body} = got
  // A redirect is not followed. It ends at a login page.
  if (code === 401 || code === 403 || Math.floor(code / 100) === 3) throw new Fault(`Jira 不接受这个账号和 token（${status}）`)
  if (code !== 200) throw new Fault(`Jira 返回 ${status}: ${[...body.slice(0, 600)].slice(0, 300).join('')}`)
  let found: Answer
  try {
    found = readAny<Answer>(answer, JSON.parse(body))
  } catch (e) {
    throw new Fault(`Jira 的回答读不懂: ${text(e)}`)
  }
  const issues = found.Issues.map(({Key, Fields: f}) => ({
    Key, Title: f.Summary, Status: f.Status.Name, Priority: f.Priority.Name, Kind: f.Issuetype.Name, Due: f.Duedate, URL: `${base}/browse/${Key}`,
  }))
  return {issues, more: !found.IsLast || found.Total > issues.length}
}
