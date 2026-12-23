import {mkdirSync, readdirSync, writeFileSync} from 'node:fs'
import {basename, join} from 'node:path'
import {Fault, wrap} from '../errors.ts'

export const maxFiles = 6
export const maxFile = 5 << 20
/** The limit of a request with files, which travel as base64. The rest of it may have 2 MB. */
export const maxUpload = (2 << 20) + (maxFiles * maxFile * 4) / 3 + (1 << 10)

/** A file that the user adds to a request. */
export interface Attachment {
  Name: string
  Data: Uint8Array
}

/** An attachment as it comes in JSON, with its data as base64. */
export function attachmentOf(given: {Name: string; Data: string}): Attachment {
  try {
    return {Name: given.Name, Data: Uint8Array.fromBase64(given.Data, {lastChunkHandling: 'strict'})}
  } catch (e) {
    throw wrap(`附件 ${given.Name} 不是有效的 base64`, e, 'input')
  }
}

// What a browser would run or open in a viewer, although it can be written in plain characters.
const MARKUP = new RegExp(
  '^[\\t\\n\\f\\r ]*<(?:!doctype html|html|head|script|iframe|h1|div|font|table|a|style|title|b|body|br|p|!--)[ >]', 'i')
const OTHER_TEXT = /^(?:[\t\n\f\r ]*<\?xml|%PDF-|%!PS-Adobe-)/

/** How a file is stored, '' if its type is not accepted. The content decides, not the name. */
export function extension(data: Uint8Array): string {
  const start = Buffer.from(data.subarray(0, 512)).toString('latin1')
  if (start.startsWith('\x89PNG\r\n\x1a\n')) return '.png'
  if (start.startsWith('\xff\xd8\xff')) return '.jpg'
  if (/^GIF8[79]a/.test(start)) return '.gif'
  if (start.startsWith('RIFF') && start.startsWith('WEBPVP', 8)) return '.webp'
  if (/^(?:\xfe\xff|\xff\xfe|\xef\xbb\xbf)/.test(start)) return '.txt'
  if (MARKUP.test(start) || OTHER_TEXT.test(start)) return ''
  return /[\x00-\x08\x0b\x0e-\x1a\x1c-\x1f]/.test(start) ? '' : '.txt'
}

export function checkFiles(files: readonly Attachment[]): void {
  if (files.length > maxFiles) throw new Fault(`最多附 ${maxFiles} 个文件`, 'input')
  for (const f of files) {
    if (f.Data.length > maxFile) throw new Fault(`内容太长：${f.Name} 超过 ${maxFile >> 20} MB`, 'input')
    if (extension(f.Data) === '') throw new Fault(`${f.Name} 不是图片，也不是纯文本`, 'input')
  }
}

// root is the directory for the files of all tasks, '' if there is none.

export const filesDir = (root: string, id: number): string => join(root, String(id))

/** Stores files, which checkFiles has accepted, under names of our own. */
export function attach(root: string, id: number, files: readonly Attachment[]): void {
  if (files.length === 0) return
  if (root === '') throw new Fault('这里不能附文件')
  const dir = filesDir(root, id)
  mkdirSync(dir, {recursive: true, mode: 0o700})
  files.forEach((f, i) => {
    try {
      writeFileSync(join(dir, `${i + 1}${extension(f.Data)}`), f.Data, {mode: 0o600})
    } catch (e) {
      throw wrap('附件没存下来', e)
    }
  })
}

/** The paths of a task's files. */
export function attached(root: string, id: number): string[] {
  if (root === '') return []
  try {
    return readdirSync(filesDir(root, id)).sort().map(name => join(filesDir(root, id), name))
  } catch {
    return []
  }
}

/** The path of the file of a task with that name. A name is only compared, so it cannot lead anywhere else. */
export const attachment = (root: string, id: number, name: string): string | undefined => attached(root, id).find(p => basename(p) === name)
