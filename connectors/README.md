# Connectors

A connector brings the messages of one chat service to the workstation. It is a folder with a description and a
program. The workstation runs the program as a process of its own, so it can be written in any language, and a crash
does not stop anything else.

A connector is not locked in: it can do whatever you can do on your computer. Only add those that you trust.

```sh
work-agent flow connector add path/to/folder    # again for a new version
work-agent flow connector remove name
```

After that it is in the page under 设置 / 聊天软件.

## connector.json

```json
{
  "name": "example",
  "title": "Example Chat",
  "group": "own",
  "about": "Which messages arrive, and which do not.",
  "help": ["Where to get the token.", "What to allow it to do."],
  "docs": "https://example.com/docs",
  "fields": [
    {"key": "server", "label": "Server", "server": true, "placeholder": "https://chat.example.com"},
    {"key": "token", "label": "Token", "kind": "secret", "help": "It only needs to read."}
  ]
}
```

- `name` is that of the folder: small letters, digits and hyphens.
- `group`: `own` (messages to the user's own account), `group` (all of the groups that a bot is in), `bot` (only what is
  said to a bot), `public` (like that, and the service needs an address on the internet), `other`.
- `sends`: `user` or `bot`, if it can send what the user writes, for in whose name that is. `files`: `true` if it can
  download files.
- `risk`: what can happen to the user. If it is there, the user has to agree to it first.
- A field has `key`, `label` and, if needed, `kind` (`text`, `secret`, `number`, `choice` with `options`, `switch`),
  `help`, `placeholder`, `default`, `optional`. Secrets are kept in the keychain. A field with `server` is the address
  of the user's server: the secrets are then for that server only. A field with `account`, such as a user name, says
  whose messages they are. When one of the two changes, the position and `c.data` are thrown away.
- The folder is copied with its subfolders, but without hidden files, links and `node_modules`.
- `run`: the command for a program that is not `main.ts`, for example `["python3", "main.py"]`.

## main.ts

```ts
import {connector, Denied, json} from 'work-agent/connector'

interface Message { id: string; room: string; from: string; text: string; at: number }

await connector(async c => {
  const headers = {authorization: `Bearer ${c.secrets.token}`}
  let after = (c.position as string | null) ?? c.since.toISOString()
  do {
    const {messages, next} = await json<{messages: Message[]; next: string}>(
      `${c.settings.server}/messages?after=${encodeURIComponent(after)}`, {headers, signal: c.signal})
    c.status('on')
    for (const m of messages) {
      await c.message({id: m.id, chat: {id: m.room}, sender: {id: m.from}, text: m.text, time: new Date(m.at)})
    }
    after = next
    c.save(after)
  } while (await c.sleep(30_000))
})
```

- `c.message` resolves when the message is stored. Tell the service that you have it, and call `c.save`, only after
  that. The same message may be handed over again; its `id` has to be the same then.
- Throw anything if the connection fails: the function is called again after a pause. Throw `Denied` if the login or a
  setting is wrong: then it stops until the user changes something.
- `c.onSend(async m => …)` sets what sends `m.text` to `m.chat`, as an answer to the message `m.reply`, in the thread
  `m.thread` if that is not empty. All three are ids that you gave the workstation. Call it in every run, as soon as you
  can send. Return the id of the new message, the same as if you had received it, or `''`. Throw if it was not sent, with
  a reason that helps the user. Never send twice: after a timeout the message may have arrived; throw `Unsure` then.
- `file.get` of a message downloads its file, if the user wants files. Leave it out if you cannot; `download` helps. When
  it throws, the message arrives without the file.
- `c.ask` asks the user for something, such as the code of a login. `c.show('qr', …)` shows a QR code.
- `c.data` is a directory for a login or a cache.
- End when `c.signal` does.
- Make the message inside `usable(() => …)`: one that somebody wrote to do harm is then left out and does not stop you.
- `src/connect/kit.ts` has the rest: `json`, `socket`, `listen` for services that send to you, `same` for signatures.

Packages go into a `package.json` next to it, with a `bun.lock`. Their install scripts do not run.

Whoever uses it needs [Bun](https://bun.com) on the computer: the workstation is machine code and cannot run TypeScript
itself. A folder in `connectors` of this repository becomes part of the program instead, with nothing else to change.

For every service that has an adapter for [Chat SDK](https://chat-sdk.dev), that adapter is nearly all of the connector:

```ts
import {createLineAdapter} from 'chat-adapter-line'
import {bridge} from 'work-agent/chatsdk'
import {connector} from 'work-agent/connector'

await connector(c => bridge(c, createLineAdapter({channelSecret: c.secrets.secret!, channelAccessToken: c.secrets.token!})))
```

It needs `chat` and `@chat-adapter/state-memory` as packages too. [line](line) is a complete example.

## Another language

The program reads lines of JSON from stdin and writes lines of JSON to stdout. What it writes to stderr is shown to the
user when something goes wrong. It has to end when stdin ends.

The first line it gets:

```json
{"type": "start", "v": 1, "settings": {"server": "https://…"}, "secrets": {"token": "…"}, "position": null, "since": "2026-01-02T03:04:05.000Z", "data": "/path/of/its/own", "files": 0}
```

What it can write:

| Line | Meaning |
|---|---|
| `{"type": "status", "state": "on", "detail": ""}` | How it is going: `connecting`, `on`, `retrying`, `login`, `failed`. After `failed` it is not started again when it ends. |
| `{"type": "message", "n": 1, "id": "…", "chat": {"id": "…", "name": "…", "direct": false}, "sender": {"id": "…", "name": "…"}, "text": "…", "time": "2026-…Z", "self": false, "mention": false, "thread": "…", "file": {"kind": "photo", "name": "…", "size": 1}}` | A message. It is answered with `{"type": "saved", "n": 1}`, or with `{"type": "refused", "n": 1, "why": "…"}` if it has to come again. |
| `{"type": "position", "value": …}` | How far it has read. It gets that at the next start. |
| `{"type": "ask", "id": "1", "label": "…", "kind": "code", "help": "…"}` | A question to the user (`text`, `code`, `password`). The answer is `{"type": "answer", "id": "1", "value": "…"}`. |
| `{"type": "show", "kind": "qr", "value": "…", "label": "…"}` | Something to look at: `qr`, `image` (data URL of a PNG), `text`, or `""` to take it away. |

To send, it gets `{"type": "send", "n": 1, "chat": "…", "thread": "…", "reply": "…", "text": "…"}` and answers
`{"type": "sent", "n": 1, "id": "…"}`, or with `"why": "…"` instead of `id` if it was not sent, and also
`"unsure": true` if it may have been.

`files` is the largest file to download in bytes, 0 for none. A file goes into the folder `files` in `data`, under a new
UUID as its name, and `file` of the message then has that name as `path`. The workstation takes it away from there.

Both sides ignore types and fields that they do not know.

## Tests

`test/connect` has a bench that runs a connector as the workstation does, with a made-up server in the place of the
service: `slack.test.ts` and `line.test.ts` are good ones to begin with.
