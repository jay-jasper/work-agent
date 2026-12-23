import {existsSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join as path} from 'node:path'
import {configOf} from '../../src/config.ts'
import {newEngines, type Engine, type RunRequest, type RunResult} from '../../src/flow/engine.ts'
import {tempDir} from './git.ts'

export {never as always, put, tempDir} from './git.ts'

/** Installs a shell script in the place of whatever is at bin. */
export function script(bin: string, body: string): void {
  rmSync(bin, {force: true})
  writeFileSync(bin, `#!/bin/sh\n${body}\n`, {mode: 0o700})
}

export const fakeEngine = (fn: (req: RunRequest, signal: AbortSignal) => RunResult | Promise<RunResult>, name = 'fake'): Engine =>
  ({name, run: async (signal, req) => fn(req, signal)})

/** A shell script posing as all engines. Call n records args<n>, stdin<n>, env<n> and schema<n> next to it. */
export interface FakeCLI {
  dir: string
  home: string
  engines: Record<string, Engine>
  read(name: string): string
  has(name: string): boolean
  args(name: string): string[]
}

/** Runs body after recording. body sees $d (the directory of the records), $n (the index of the call) and $out (the file of codex -o). */
export function newFakeCLI(body: string): FakeCLI {
  const dir = tempDir()
  const home = tempDir()
  const bin = path(dir, 'cli')
  script(bin, `d=$(dirname "$0")
n=$(ls "$d" | grep -c '^args')
printf '%s\\n' "$@" > "$d/args$n"
cat > "$d/stdin$n"
env > "$d/env$n"
while [ $# -gt 0 ]; do
	[ "$1" = -o ] && out=$2
	[ "$1" = --output-schema ] && cp "$2" "$d/schema$n"
	shift
done
${body}`)
  const runners = {claude: {bin}, codex: {bin}, grok: {bin}, agy: {bin}}
  const read = (name: string) => readFileSync(path(dir, name), 'utf8')
  return {
    dir, home, engines: newEngines(configOf({dispatcher: {runners}}), home), read,
    has: name => existsSync(path(dir, name)), args: name => read(name).replace(/\n$/, '').split('\n'),
  }
}
