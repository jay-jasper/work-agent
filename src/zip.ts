import {closeSync, createReadStream, fstatSync, fsyncSync, openSync, readSync, writeSync} from 'node:fs'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {crc32, createDeflateRaw, createInflateRaw} from 'node:zlib'
import {Fault, wrap} from './errors.ts'

// shortcut: no zip64, so 4 GB for a file and for the whole zip and 65534 files are the limits; add it when a backup gets there.
const MAX_BYTES = 0xffff_fffe
const MAX_FILES = 0xfffe
/** Of the list of files, which is read into memory. */
const MAX_DIRECTORY = 64 << 20

const LOCAL = 0x04034b50
const CENTRAL = 0x02014b50
const END = 0x06054b50
const END_SIZE = 22
const STORED = 0
const DEFLATED = 8
const ENCRYPTED = 1
const UTF8 = 1 << 11
const UNIX = 3
const REGULAR = 0o100000

const tooBig = (what: string): Fault => new Fault(`${what}，超过了 zip 文件不用 zip64 时的上限（每个文件和总共 4 GB，65534 个文件）`)
const damaged = (why: string): Fault => new Fault(`zip 文件坏了: ${why}`)

function writeAll(fd: number, b: Uint8Array, at: number): void {
  for (let n = 0; n < b.length;) n += writeSync(fd, b, n, b.length - n, at + n)
}

/** Reads size bytes at a place in a file. Throws if there are fewer. */
function readAt(fd: number, at: number, size: number): Buffer {
  const b = Buffer.alloc(size)
  for (let n = 0; n < size;) {
    const more = readSync(fd, b, n, size - n, at + n)
    if (more === 0) throw damaged('它不完整')
    n += more
  }
  return b
}

/** Writes a new zip that only the user can read. Files are compressed on the way, so they may be larger than memory. */
export class ZipWriter {
  readonly #fd: number
  readonly #central: Buffer[] = []
  #at = 0

  constructor(path: string, readonly modified: Date) {
    this.#fd = openSync(path, 'wx', 0o600)
  }

  async add(signal: AbortSignal, name: string, content: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): Promise<void> {
    if (this.#central.length === MAX_FILES) throw tooBig('文件太多')
    const start = this.#at
    const bytes = Buffer.from(name)
    this.#put(Buffer.alloc(30 + bytes.length)) // its values are known at the end
    let crc = 0
    let size = 0
    await pipeline(Readable.from(content), async function* (all: AsyncIterable<Uint8Array>) {
      for await (const b of all) {
        crc = crc32(b, crc)
        size += b.length
        yield b
      }
    }, createDeflateRaw(), async (all: AsyncIterable<Uint8Array>) => {
      for await (const b of all) this.#put(b)
    }, {signal})
    if (size > MAX_BYTES) throw tooBig(name)

    const m = this.modified
    // What both headers have in common.
    const facts = Buffer.alloc(26)
    facts.writeUInt16LE(20, 0) // the version that is needed to read it
    facts.writeUInt16LE(UTF8, 2)
    facts.writeUInt16LE(DEFLATED, 4)
    facts.writeUInt16LE((m.getHours() << 11) | (m.getMinutes() << 5) | (m.getSeconds() >> 1), 6)
    facts.writeUInt16LE(((m.getFullYear() - 1980) << 9) | ((m.getMonth() + 1) << 5) | m.getDate(), 8)
    facts.writeUInt32LE(crc, 10)
    facts.writeUInt32LE(this.#at - start - 30 - bytes.length, 14)
    facts.writeUInt32LE(size, 18)
    facts.writeUInt16LE(bytes.length, 22)
    const local = Buffer.alloc(4)
    local.writeUInt32LE(LOCAL)
    writeAll(this.#fd, Buffer.concat([local, facts, bytes]), start)

    const before = Buffer.alloc(6)
    before.writeUInt32LE(CENTRAL)
    before.writeUInt16LE((UNIX << 8) | 20, 4)
    const after = Buffer.alloc(14)
    after.writeUInt32LE(((REGULAR | 0o600) << 16) >>> 0, 6)
    after.writeUInt32LE(start, 10)
    this.#central.push(Buffer.concat([before, facts, after, bytes]))
  }

  #put(b: Uint8Array): void {
    if (this.#at + b.length > MAX_BYTES) throw tooBig('内容太多')
    writeAll(this.#fd, b, this.#at)
    this.#at += b.length
  }

  /** Completes the zip. Without it there is only a part of one. */
  finish(): void {
    const [start, n] = [this.#at, this.#central.length]
    for (const entry of this.#central) this.#put(entry)
    const end = Buffer.alloc(END_SIZE)
    end.writeUInt32LE(END)
    end.writeUInt16LE(n, 8)
    end.writeUInt16LE(n, 10)
    end.writeUInt32LE(this.#at - start, 12)
    end.writeUInt32LE(start, 16)
    this.#put(end)
    fsyncSync(this.#fd)
  }

  close(): void {
    closeSync(this.#fd)
  }
}

/** A file in a zip. Everything here is what the zip says of itself. */
export interface ZipEntry {
  name: string
  /** Not a directory, link or device. */
  regular: boolean
  method: number
  encrypted: boolean
  crc: number
  packed: number
  size: number
  /** Where it starts in the zip. */
  at: number
}

/** Reads a zip that anybody may have made. */
export class ZipReader {
  readonly entries: ZipEntry[] = []
  readonly #path: string
  readonly #fd: number
  /** Where the list of files starts and the files end. */
  #end = 0

  constructor(path: string) {
    this.#path = path
    this.#fd = openSync(path, 'r')
    try {
      this.#list()
    } catch (e) {
      this.close()
      throw e
    }
  }

  #list(): void {
    const {size} = fstatSync(this.#fd)
    const from = Math.max(0, size - END_SIZE - 0xffff) // a comment may follow
    const tail = readAt(this.#fd, from, size - from)
    let i = tail.length - END_SIZE
    while (i >= 0 && !(tail.readUInt32LE(i) === END && i + END_SIZE + tail.readUInt16LE(i + 20) <= tail.length)) i--
    if (i < 0) throw damaged('没有结尾，不是 zip 或者不完整')
    const [n, length, start] = [tail.readUInt16LE(i + 10), tail.readUInt32LE(i + 12), tail.readUInt32LE(i + 16)]
    if (n > MAX_FILES || length > MAX_BYTES || start > MAX_BYTES) throw tooBig('内容太多')
    if (start + length !== from + i || length > MAX_DIRECTORY) throw damaged('目录的位置不对')
    this.#end = start
    const list = readAt(this.#fd, start, length)
    let at = 0
    while (at < length) {
      if (at + 46 > length || list.readUInt32LE(at) !== CENTRAL) throw damaged('目录看不懂')
      const [name, extra, comment] = [list.readUInt16LE(at + 28), list.readUInt16LE(at + 30), list.readUInt16LE(at + 32)]
      const next = at + 46 + name + extra + comment
      if (next > length) throw damaged('目录看不懂')
      const e = {
        name: list.toString('utf8', at + 46, at + 46 + name), regular: true, method: list.readUInt16LE(at + 10),
        encrypted: (list.readUInt16LE(at + 8) & ENCRYPTED) !== 0, crc: list.readUInt32LE(at + 16), packed: list.readUInt32LE(at + 20),
        size: list.readUInt32LE(at + 24), at: list.readUInt32LE(at + 42),
      }
      if (Math.max(e.packed, e.size, e.at) > MAX_BYTES) throw tooBig(e.name)
      const type = [UNIX, 19 /* macOS */].includes(list[at + 5]!) ? list.readUInt16LE(at + 40) & 0o170000 : 0
      e.regular = !e.name.endsWith('/') && (type === 0 || type === REGULAR)
      this.entries.push(e)
      at = next
    }
    if (this.entries.length !== n) throw damaged('文件的数量不对')
  }

  /** Writes the content of e to a new file that only the user can read. What is there after an error is worth nothing. */
  async unpack(signal: AbortSignal, e: ZipEntry, to: string): Promise<void> {
    if (e.encrypted || (e.method !== STORED && e.method !== DEFLATED)) throw new Fault(`${e.name} 加了密或用了别的压缩方法，读不了`)
    if (e.at + 30 > this.#end) throw damaged(`${e.name} 的位置不对`)
    // Only for the place of the content: the sizes may come after it, and are in the list anyway.
    const head = readAt(this.#fd, e.at, 30)
    const start = e.at + 30 + head.readUInt16LE(26) + head.readUInt16LE(28)
    if (head.readUInt32LE(0) !== LOCAL || start + e.packed > this.#end) throw damaged(`${e.name} 的位置不对`)
    const fd = openSync(to, 'wx', 0o600)
    try {
      let crc = 0
      let size = 0
      const packed = e.packed === 0 ? Readable.from([]) : createReadStream(this.#path, {start, end: start + e.packed - 1})
      const write = async (all: AsyncIterable<Uint8Array>) => {
        for await (const b of all) {
          if (size + b.length > e.size) throw damaged(`${e.name} 比它说的大`)
          writeAll(fd, b, size)
          crc = crc32(b, crc)
          size += b.length
        }
      }
      try {
        if (e.method === STORED) await pipeline(packed, write, {signal})
        else await pipeline(packed, createInflateRaw(), write, {signal})
      } catch (err) {
        throw err instanceof Fault ? err : wrap(`${e.name} 解不开`, err)
      }
      if (size !== e.size || crc !== e.crc) throw damaged(`${e.name} 的内容不对`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  close(): void {
    closeSync(this.#fd)
  }
}
