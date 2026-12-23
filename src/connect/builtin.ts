// The connectors in the directory connectors are part of the program: a new one there needs no change here.

const named = <T>(found: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(found).map(([path, x]) => [path.split('/').at(-2)!, x]))

/** What each connector that comes with the program says about itself. */
export const BUILTIN = named(import.meta.glob('../../connectors/*/connector.json', {eager: true, query: '?raw', import: 'default'}) as Record<string, string>)
const programs = named(import.meta.glob('../../connectors/*/main.ts'))

/** What connectors that somebody else wrote import as work-agent/connector and work-agent/chatsdk. */
export const KIT = Object.fromEntries(
  Object.entries(import.meta.glob(['./kit.ts', './chatsdk.ts'], {eager: true, query: '?raw', import: 'default'}) as Record<string, string>)
    .map(([path, source]) => [path.slice(2), source]))

/** The command with which the program runs one of its connectors instead of itself. */
export const RUN = 'run-connector'

/** Runs a connector in this process, until it ends the process. */
export async function runBuiltin(name: string): Promise<void> {
  if (!Object.hasOwn(programs, name)) throw new Error(`no connector ${name}`)
  await programs[name]!()
}
