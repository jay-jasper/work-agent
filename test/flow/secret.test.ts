import {afterEach, expect, test} from 'bun:test'
import {getSecret, keychain, setSecret} from '../../src/flow/secret.ts'
import './rig.ts' // replaces the keychain

const run = keychain.run
afterEach(() => {
  keychain.run = run
  keychain.there = true
  delete process.env.X_TOKEN
})

test('a secret is stored, read and removed, and never in an argument', async () => {
  const args: string[] = []
  keychain.run = (input, ...given) => {
    args.push(...given)
    return run(input, ...given)
  }
  expect(await getSecret('', 'gitlab@git.example')).toBe('')
  await setSecret('gitlab@git.example', String.raw`s3cret\"x`)
  expect(await getSecret('', 'gitlab@git.example')).toBe(String.raw`s3cret\"x`)
  process.env.X_TOKEN = 'env'
  expect(await getSecret('X_TOKEN', 'gitlab@git.example')).toBe('env')
  await setSecret('gitlab@git.example', '')
  expect(await getSecret('', 'gitlab@git.example')).toBe('')
  await setSecret('gitlab@git.example', '') // is gone already
  expect(args.join(' ')).not.toContain('s3cret')
})

test('what could become another command is refused', async () => {
  for (const bad of ['a\nb', 'a b\x00', 'ä']) await expect(setSecret('x', bad)).rejects.toThrow('不可见')
  for (const name of ['a b', 'a\n-i', '']) await expect(setSecret(name, 'x')).rejects.toThrow('密钥名称不对')
})

test('a value that did not arrive is an error', async () => {
  keychain.run = async () => ''
  await expect(setSecret('x', 'value')).rejects.toThrow('没能存进钥匙串')
})

test('without a keychain there are only variables', async () => {
  keychain.there = false
  expect(await getSecret('', 'x')).toBe('')
  await setSecret('x', '')
  await expect(setSecret('x', 'value')).rejects.toThrow('环境变量')
})
