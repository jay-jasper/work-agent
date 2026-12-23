import {connector, Denied, listen, same, type ChatMessage} from 'work-agent/connector'

interface Skill { userRequest?: {utterance?: string; user?: {id?: string}} }

await connector(async c => {
  const {secret = ''} = c.secrets
  if (secret.length < 16) throw new Denied('密钥至少要 16 位')
  // Kakao waits 5 seconds and asks only once, so the message is kept here until it is stored.
  const keep = async (m: ChatMessage) => {
    do {
      try {
        return await c.message(m)
      } catch (e) {
        console.error(e)
      }
    } while (await c.sleep(5000))
  }
  await listen(c, async req => {
    if (!same(req.headers.get('x-api-key') ?? '', secret)) return new Response('', {status: 401})
    const {utterance = '', user} = (await req.json().catch(() => ({})) as Skill).userRequest ?? {}
    if (!user?.id) return new Response('', {status: 400})
    // Kakao gives a message no id and no time.
    void keep({
      id: crypto.randomUUID(), chat: {id: user.id, direct: true}, text: utterance, time: new Date(),
      sender: {id: user.id, name: `KakaoTalk 用户 ${user.id.slice(0, 6)}`},
    })
    return Response.json({version: '2.0', data: {}}) // without a template, the text of the block is shown
  })
})
