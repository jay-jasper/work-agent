import {expect, test} from 'bun:test'
import {readFileSync, statSync} from 'node:fs'
import {join} from 'node:path'
import {isKind} from '../../src/errors.ts'
import {attach, attached, attachment, attachmentOf, checkFiles, extension, maxFile, maxFiles, maxUpload} from '../../src/flow/attach.ts'
import {tempDir} from './git.ts'
import {thrown} from './judge.ts'

const latin = (s: string): Uint8Array => Buffer.from(s, 'latin1')
const png = latin('\x89PNG\r\n\x1a\n0000')

test('the content of a file decides its type', () => {
  for (const [content, want] of [
    ['\x89PNG\r\n\x1a\n00', '.png'], ['\xff\xd8\xff\xe0', '.jpg'], ['GIF87a', '.gif'], ['GIF89a', '.gif'], ['RIFF1234WEBPVP8 ', '.webp'],
    ['', '.txt'], ['panic: x\n', '.txt'], ['\xe4\xb8\xad', '.txt'], ['\xef\xbb\xbfab', '.txt'], ['\xff\xfea\x00', '.txt'], ['a <html>', '.txt'],
    ['<pre>x', '.txt'], ['a\x1b[0m', '.txt'], [`${'a'.repeat(512)}\x00`, '.txt'],
    ['PK\x03\x04 0000', ''], ['a\x00', ''], [' \n<HTML>', ''], ['<script src=x>', ''], ['<!-- x', ''], ['<!DOCTYPE html>', ''], ['<?xml version', ''],
    ['%PDF-1.4', ''], ['%!PS-Adobe-3', ''], ['RIFF1234WAVE\x00', ''], ['\x1f\x8b\x08', ''],
  ] as const) expect([content, extension(latin(content))]).toEqual([content, want])
})

test('files are checked, stored under names of our own and found again', async () => {
  const refused = async (files: Parameters<typeof checkFiles>[0], why: string) => {
    const e = await thrown(() => checkFiles(files))
    expect([e.message.includes(why), isKind(e, 'input')]).toEqual([true, true])
  }
  await refused([{Name: 'a.zip', Data: latin('PK\x03\x04 0000')}], 'a.zip 不是图片')
  await refused(Array(maxFiles + 1).fill({Name: 'a.png', Data: png}), '最多附 6 个')
  await refused([{Name: 'a.txt', Data: new Uint8Array(maxFile + 1).fill(97)}], 'a.txt 超过 5 MB')
  checkFiles([{Name: 'a.txt', Data: new Uint8Array(maxFile).fill(97)}])

  const root = join(tempDir(), 'files')
  const files = [{Name: '../../x.png', Data: png}, {Name: 'err.log', Data: Buffer.from('panic: 空指针')}]
  attach(root, 1, files)
  expect(attached(root, 1)).toEqual([join(root, '1', '1.png'), join(root, '1', '2.txt')])
  expect(Buffer.compare(readFileSync(join(root, '1', '1.png')), png)).toBe(0)
  expect([statSync(join(root, '1')).mode & 0o777, statSync(join(root, '1', '2.txt')).mode & 0o777]).toEqual([0o700, 0o600])
  expect(attachment(root, 1, '1.png')).toBe(join(root, '1', '1.png'))
  expect([attachment(root, 1, '../../flow.db'), attachment(root, 1, '')]).toEqual([undefined, undefined])
  expect([attached(root, 2), attached('', 1)]).toEqual([[], []])
  attach('', 1, [])
  expect(() => attach('', 1, files)).toThrow('这里不能附文件')
})

test('files travel as base64', async () => {
  const given = attachmentOf({Name: 'x', Data: Buffer.from('hi').toString('base64')})
  expect([given.Name, Buffer.from(given.Data).toString()]).toEqual(['x', 'hi'])
  for (const bad of ['a', '!!!!', 'aGk']) expect(isKind(await thrown(() => attachmentOf({Name: 'x', Data: bad})), 'input')).toBe(true)
  expect(maxUpload).toBeGreaterThan(maxFiles * Buffer.alloc(maxFile).toString('base64').length)
})
