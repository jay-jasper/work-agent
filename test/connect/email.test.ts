import {expect, onTestFinished, test} from 'bun:test'
import {createServer, type Socket} from 'node:net'
import {brief, run} from './bench.ts'

const start = Math.floor(Date.now() / 1000) * 1000 - 3_600_000
const at = (min: number) => new Date(start + min * 60_000)
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** 07-Dec-2026 01:02:03 +0000, as IMAP writes a time. */
const internal = (d: Date) => d.toUTCString().replace(/^\w+, (\d+) (\w+) (\d+) (\S+).*/, (_, day: string, m: string, y: string, t: string) =>
  `${day}-${months.find(x => x === m)}-${y} ${t} +0000`)

interface Mail { uid: number; time: Date; from: string; to: string; subject: string; head?: string; structure: string; parts: Record<string, string> }
const person = (a: string) => { const [name, box, host] = a.split('|'); return `((${name ? `"${name}"` : 'NIL'} NIL "${box}" "${host}"))` }
const text = (type: string, body: string, enc = '8BIT') =>
  `("TEXT" "${type}" ("CHARSET" "UTF-8") NIL NIL "${enc}" ${Buffer.byteLength(body)} 1 NIL NIL NIL NIL)`
const mail = (uid: number, o: Partial<Mail>): Mail => {
  const body = `第 ${uid} 封`
  return {uid, time: at(uid), from: 'Chen|chen|example.com', to: 'Me|me|example.com', subject: `S${uid}`, structure: text('PLAIN', body),
    parts: {1: body}, ...o}
}

/** An IMAP server that knows as much of RFC 3501 as is needed here. */
async function imap(mails: Mail[], o: {login?: boolean; validity?: number} = {}) {
  const said: string[] = []
  const clients = new Set<Socket>()
  const literal = (s: string) => `{${Buffer.byteLength(s)}}\r\n${s}`
  const server = createServer(s => {
    clients.add(s)
    s.on('error', () => {})
    const say = (...l: string[]) => { for (const x of l) s.write(`${x}\r\n`) }
    let idle = ''
    let rest = ''
    say('* OK [CAPABILITY IMAP4rev1 ID IDLE] ready')
    s.on('data', d => {
      const all = (rest + d.toString()).split('\r\n')
      rest = all.pop()!
      for (const line of all) {
        if (line === 'DONE') { say(`${idle} OK done`); continue }
        const [tag = '', ...words] = line.split(' ')
        const command = words.join(' ')
        said.push(command)
        const range = /^UID FETCH (\S+)/.exec(command)?.[1]
        if (range) {
          const [a, b] = range.split(':')
          const top = Math.max(...mails.map(m => m.uid))
          const wanted = b === '*' ? mails.filter(m => m.uid >= Math.min(Number(a), top)) : mails.filter(m => range.split(',').some(r => {
            const [x, y] = r.split(':').map(Number)
            return m.uid >= x! && m.uid <= (y ?? x!)
          }))
          for (const m of wanted) {
            const answer = [`UID ${m.uid}`, `INTERNALDATE "${internal(m.time)}"`]
            if (command.includes('ENVELOPE')) {
              answer.push(`ENVELOPE ("${m.time.toUTCString()}" ${literal(m.subject)} ${person(m.from)} NIL NIL ${person(m.to)}`
                + ` NIL NIL NIL "<${m.uid}@example.com>")`)
              answer.push(`BODYSTRUCTURE ${m.structure}`)
            }
            const fields = /BODY\.PEEK(\[HEADER\.FIELDS \([^)]*\)\])/.exec(command)?.[1]
            if (fields) answer.push(`BODY${fields} ${literal(`${m.head ?? ''}\r\n`)}`)
            for (const [, part, what, from] of command.matchAll(/BODY\.PEEK\[(TEXT|[\d.]*\d)(\.MIME)?\](?:<(\d+)\.\d+>)?/g)) {
              answer.push(what ? `BODY[${part}.MIME] ${literal(m.parts[`${part}.MIME`] ?? 'Content-Type: text/plain; charset=utf-8\r\n\r\n')}`
                : `BODY[${part}]${from ? `<${from}>` : ''} ${literal(from === '0' || !from ? m.parts[part === 'TEXT' ? '1' : part!] ?? '' : '')}`)
            }
            if (command.includes('BODY.PEEK[HEADER]')) answer.push(`BODY[HEADER] ${literal('Content-Type: text/plain; charset=utf-8\r\n\r\n')}`)
            say(`* ${mails.indexOf(m) + 1} FETCH (${answer.join(' ')})`)
          }
        }
        if (command.startsWith('ID')) say('* ID NIL')
        if (command.startsWith('LIST')) say('* LIST () "/" INBOX')
        if (command.startsWith('EXAMINE')) {
          say(`* ${mails.length} EXISTS`, `* OK [UIDVALIDITY ${o.validity ?? 7}] ok`,
            `* OK [UIDNEXT ${Math.max(0, ...mails.map(m => m.uid)) + 1}] ok`, `${tag} OK [READ-ONLY] ok`)
        } else if (command.startsWith('UID SEARCH')) say(`* SEARCH ${mails.map(m => m.uid).join(' ')}`, `${tag} OK ok`)
        else if (command === 'IDLE') { idle = tag; say('+ idling') }
        else if (command.startsWith('LOGIN') && o.login === false) say(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`)
        else say(`${tag} OK ok`)
      }
    })
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const drop = () => { for (const s of clients) s.destroy(); clients.clear() }
  onTestFinished(() => { drop(); server.close() })
  const {port} = server.address() as {port: number}
  return {
    said, drop, given: {settings: {server: '127.0.0.1', port: String(port), user: 'me@example.com', folder: ''}, secrets: {password: 'hush'}},
    arrive: (m: Mail) => { mails.push(m); for (const s of clients) s.write(`* ${mails.length} EXISTS\r\n`) },
  }
}

const html = '<html><head><title>T</title><style>p{color:red}</style></head><body><!-- x --><p>你好&nbsp;&lt;me&gt;</p><div>请看<b>附件</b></div>'
  + '<div>On Mon, Li wrote:</div><blockquote>旧的</blockquote></body></html>'
const mails = (): Mail[] => [
  mail(1, {time: at(-60 * 30)}),
  mail(2, {head: 'References: <a@example.com> <b@example.com>\r\n',
    parts: {1: '收到。\r\n\r\n他写道：\r\n周五见\r\n\r\nOn Mon, 7 Dec 2026, Me <me@example.com>\r\nwrote:\r\n> 周五行吗\r\n> 谢谢\r\n'}}),
  mail(3, {from: 'Shop|news|shop.example', head: 'List-Unsubscribe: <https://shop.example/u>\r\n', subject: '=?UTF-8?B?5omT5oqY?='}),
  mail(4, {from: 'Me|me|example.com', to: 'Li|li|example.com'}),
  mail(5, {
    to: 'Team|team|example.com', parts: {
      2: 'UERG', '2.MIME': 'Content-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n',
      '1.1': html, '1.1.MIME': 'Content-Type: text/html; charset=utf-8\r\n\r\n',
    },
    structure: `((${text('HTML', html)}`
      + `("IMAGE" "PNG" ("NAME" "logo.png") "<l>" NIL "BASE64" 10 NIL ("INLINE" ("FILENAME" "logo.png")) NIL NIL)`
      + ` "RELATED" ("BOUNDARY" "b") NIL NIL NIL)`
      + '("APPLICATION" "PDF" ("NAME" "a.pdf") NIL NIL "BASE64" 1234 NIL ("ATTACHMENT" ("FILENAME" "a.pdf")) NIL NIL)'
      + ' "MIXED" ("BOUNDARY" "c") NIL NIL NIL)',
  }),
]

test('IMAP mails arrive without being marked as read', async () => {
  const {given, said, arrive} = await imap(mails())
  const r = run('email', given)
  expect((await r.got(4)).map(brief)).toEqual([
    {chat: 'chen@example.com Chen', from: 'chen@example.com Chen', id: '<2@example.com>', text: 'S2\n收到。\n\n他写道：\n周五见', at: at(2).toISOString(),
      me: true, thread: '<a@example.com>'},
    {chat: 'news@shop.example Shop', from: 'news@shop.example Shop', id: '<3@example.com>', text: '打折\n第 3 封', at: at(3).toISOString()},
    {chat: 'li@example.com Li', from: 'me@example.com Me', id: '<4@example.com>', text: 'S4\n第 4 封', at: at(4).toISOString(), self: true},
    {chat: 'chen@example.com Chen', from: 'chen@example.com Chen', id: '<5@example.com>', text: 'S5\n你好 <me>\n请看附件', at: at(5).toISOString(),
      file: 'document a.pdf 1234'},
  ])
  await r.on()
  await r.until('it idles', () => said.includes('IDLE'))
  arrive(mail(6, {}))
  expect((await r.got(5))[4]!.text).toBe('S6\n第 6 封')
  await r.until('it is saved', () => (r.position as {uid: number}).uid === 6)
  expect(r.position).toEqual({validity: '7', uid: 6})
  expect(said.filter(s => /^(?:SELECT|STORE|UID STORE)|BODY\[/.test(s))).toEqual([])
  expect(said.some(s => s.startsWith('ID ("name"'))).toBe(true) // 163 wants it
  expect(await r.stop()).toBe(0)
})

test('IMAP goes on where it was, and only after a mail is stored', async () => {
  const {given, drop} = await imap(mails())
  const r = run('email', {...given, position: {validity: '7', uid: 3}})
  let full = true
  r.refuse = m => (full && m.message_id === '<5@example.com>' ? '磁盘满了' : '')
  await r.until('it tries again', () => r.states.some(s => s.startsWith('retrying')))
  expect(r.position).toEqual({validity: '7', uid: 4})
  full = false
  expect((await r.got(2)).map(m => m.message_id)).toEqual(['<4@example.com>', '<5@example.com>'])
  await r.on()
  drop()
  await r.until('it connects again', () => r.states.filter(s => s === 'on').length > 1)
  expect(r.messages.length).toBe(2)
})

test('IMAP UIDs of another UIDVALIDITY mean nothing', async () => {
  const r = run('email', {...(await imap(mails(), {validity: 8})).given, position: {validity: '7', uid: 100}})
  await r.got(4)
})

test('IMAP with a wrong password does not try again', async () => {
  const r = run('email', (await imap([], {login: false})).given)
  await r.until('it gives up', () => r.states.some(s => s.startsWith('failed 127.0.0.1 不认这个地址和密码')))
  expect(r.stderr + r.states.join('')).not.toContain('hush')
})

test('IMAP downloads the first file of a mail if the user wants that', async () => {
  const {given, said} = await imap(mails())
  const off = run('email', given)
  await off.got(4)
  expect(said.some(s => s.includes('BODY.PEEK[2]'))).toBe(false)
  const r = run('email', {...given, files: 2000})
  await r.got(4)
  expect([...r.files]).toEqual([['<5@example.com>', 'PDF']])
  expect(said.filter(s => /BODY\[/.test(s))).toEqual([]) // would mark it as read
})
