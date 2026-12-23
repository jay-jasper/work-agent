import {join} from 'node:path'
import {networkMiddlewares, TelegramClient} from '@mtcute/bun'
import {LogManager} from '@mtcute/bun/utils.js'
import {connector, Denied} from 'work-agent/connector'
import {Sync} from './sync.ts'

process.umask(0o077) // the login is in c.data

await connector(async c => {
  const apiId = Number(c.settings.api_id)
  if (!Number.isInteger(apiId) || apiId <= 0) throw new Denied('api_id 是一串数字')
  const sync = new Sync(c)
  const tg = new TelegramClient({
    apiId, apiHash: c.secrets.api_hash!, storage: join(c.data, 'session'), logLevel: LogManager.WARN,
    initConnectionOptions: {deviceModel: 'work-agent'}, updates: {onChannelTooLong: () => sync.again()},
    network: {middlewares: networkMiddlewares.basic({floodWaiter: {maxWait: 300_000}})},
  })
  tg.onError.add(e => console.error(e.message))
  try {
    await sync.follow(tg)
  } finally {
    await tg.destroy()
  }
})
