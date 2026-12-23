import {expect, test} from 'bun:test'
import {readFileSync} from 'node:fs'

/** The page has no build step and no exports, so its Markdown is cut out of the file. */
function markdown(text: string): string {
  const src = readFileSync(new URL('../src/ui/desk.js', import.meta.url), 'utf8')
  const part = src.slice(src.indexOf('const links = '), src.indexOf('function reportMode'))
  const h = (s: TemplateStringsArray, ...v: unknown[]): string =>
    s.reduce((all, x, i) => all + [v[i - 1]].flat(9).filter(y => y !== false && y != null).join('') + x)
  return (new Function('h', `${part};return markdown`)(h) as (text: string) => string[])(text).join('')
}

test('the page shows text, links and logs written in Markdown', () => {
  expect(markdown('普通 **粗**')).toBe('<p>普通 <strong>粗</strong></p>')
  expect(markdown('见 [站](https://a.example/x)')).toContain('<a href="https://a.example/x"')
  expect(markdown('见 [3](#t3)')).toContain('data-ref="#t3"')
  expect(markdown('[坏](javascript:x)')).toBe('<p>[坏](javascript:x)</p>')
  expect(markdown('依据[^2] `a*b`')).toMatch(/data-n="2".*<code>a\*b<\/code>/)
  expect(markdown('没过的：test\n\n```\nFAIL **x**\n```')).toBe('<p>没过的：test</p><pre tabindex="0">FAIL **x**</pre>')
})
