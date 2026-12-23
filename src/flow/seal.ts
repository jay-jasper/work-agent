import {createCipheriv, createDecipheriv, randomBytes, scrypt} from 'node:crypto'
import {closeSync, createReadStream, createWriteStream, openSync, readSync, renameSync, rmSync, statSync, type WriteStream} from 'node:fs'
import {pipeline} from 'node:stream/promises'
import {Fault} from '../errors.ts'

// An encrypted file: MAGIC, salt, nonce, the content under AES-256-GCM, tag. The key comes from a password.

const MAGIC = Buffer.from('work-agent sealed 1\n')
const SALT = 16
const NONCE = 12
const TAG = 16
const HEAD = MAGIC.length + SALT + NONCE

const keyOf = (password: string, salt: Buffer): Promise<Buffer> => new Promise((done, fail) => {
  scrypt(password.normalize('NFKC'), salt, 32, {N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28}, (e, key) => (e ? fail(e) : done(key)))
})

/** A new file that only the user can read. It is there at once, or an error could remove it before it is made. */
const fresh = (path: string): WriteStream => createWriteStream('', {fd: openSync(path, 'wx', 0o600)})

/** Writes the file at from, encrypted, to a new one at to. */
export async function seal(signal: AbortSignal, from: string, to: string, password: string): Promise<void> {
  const salt = randomBytes(SALT)
  const nonce = randomBytes(NONCE)
  const head = Buffer.concat([MAGIC, salt, nonce])
  const cipher = createCipheriv('aes-256-gcm', await keyOf(password, salt), nonce, {authTagLength: TAG})
  cipher.setAAD(head)
  const part = `${to}.${randomBytes(4).toString('hex')}.part`
  try {
    await pipeline(async function* () {
      yield head
      for await (const b of createReadStream(from) as AsyncIterable<Buffer>) yield cipher.update(b)
      yield cipher.final()
      yield cipher.getAuthTag()
    }, fresh(part), {signal})
    renameSync(part, to)
  } finally {
    rmSync(part, {force: true})
  }
}

function headOf(path: string): Buffer {
  const fd = openSync(path, 'r')
  try {
    const head = Buffer.alloc(HEAD)
    return head.subarray(0, readSync(fd, head, 0, HEAD, 0))
  } finally {
    closeSync(fd)
  }
}

export const isSealed = (path: string): boolean => headOf(path).subarray(0, MAGIC.length).equals(MAGIC)

/** Writes the content of a sealed file to a new one at to. Nothing is left there if the password or the file is wrong. */
export async function unseal(signal: AbortSignal, from: string, to: string, password: string): Promise<void> {
  const head = headOf(from)
  const {size} = statSync(from)
  const wrong = (e?: unknown) => new Fault('密码不对，或者文件坏了', 'input', e)
  if (size < HEAD + TAG) throw wrong()
  const tag = Buffer.alloc(TAG)
  const fd = openSync(from, 'r')
  try {
    readSync(fd, tag, 0, TAG, size - TAG)
  } finally {
    closeSync(fd)
  }
  const salt = head.subarray(MAGIC.length, MAGIC.length + SALT)
  const decipher = createDecipheriv('aes-256-gcm', await keyOf(password, salt), head.subarray(HEAD - NONCE), {authTagLength: TAG})
  decipher.setAAD(head)
  decipher.setAuthTag(tag)
  let checked = false
  try {
    await pipeline(async function* () {
      if (size > HEAD + TAG) for await (const b of createReadStream(from, {start: HEAD, end: size - TAG - 1}) as AsyncIterable<Buffer>) yield decipher.update(b)
      let rest: Buffer
      try {
        rest = decipher.final()
      } catch (e) {
        throw wrong(e)
      }
      checked = true
      yield rest
    }, fresh(to), {signal})
  } finally {
    if (!checked) rmSync(to, {force: true})
  }
}
