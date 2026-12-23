import {createLineAdapter} from 'chat-adapter-line'
import {bridge} from 'work-agent/chatsdk'
import {connector, json} from 'work-agent/connector'

await connector(async c => {
  const {secret, token} = c.secrets
  const headers = {authorization: `Bearer ${token}`}
  await json('https://api.line.me/v2/bot/info', {headers, signal: c.signal}) // the adapter would go on with a wrong token
  const members = new Map<string, string>()
  return bridge(c, createLineAdapter({channelSecret: secret!, channelAccessToken: token!}), {
    longest: {size: 5000, unit: '字'},
    why: ({message}) => (message.includes('monthly limit') ? '这个月能发的消息用完了。对方发来消息后一分钟内回复不占数量'
      : message.includes('Failed to send') ? 'LINE 找不到这个人或群' : undefined),
    each: async m => {
      // Who is in a group need not be a friend of the bot, and then only the group knows the name.
      const [, , kind, id] = m.chat.id.split(':')
      if (kind === 'user' || m.sender.name !== m.sender.id) return m
      const key = `${id}/member/${m.sender.id}`
      if (!members.has(key)) {
        const found = await json<{displayName: string}>(`https://api.line.me/v2/bot/${kind}/${key}`, {headers, signal: c.signal}).catch(() => undefined)
        members.set(key, found?.displayName ?? m.sender.id)
      }
      return {...m, sender: {...m.sender, name: members.get(key)!}}
    },
  })
})
