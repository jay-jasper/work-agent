/** What a caller may have to tell apart. An error can be of several kinds, and has those of its causes too. */
export type Kind =
  | 'environment' // no rework can fix it: login, quota, network, timeout, a program that does not start
  | 'timeout'
  | 'passing' // goes away by itself: network, a server that is overloaded
  | 'quota' // comes back at some time
  | 'cancelled'
  | 'badAnswer' // a session answered in the wrong form
  | 'askUser' // repeating the step cannot fix it
  | 'input' // the request was wrong, not the program
  | 'notFound'
  | 'notWaiting'
  | 'baselineRed'
  | 'stopping'
  | 'running'
  | 'steering' // files that steer agents were changed

export class Fault extends Error {
  readonly kinds: readonly Kind[]
  constructor(message: string, kinds: Kind | readonly Kind[] = [], cause?: unknown) {
    super(message, cause === undefined ? undefined : {cause})
    this.name = 'Fault'
    this.kinds = typeof kinds === 'string' ? [kinds] : kinds
  }
}

export const text = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** Puts what was being done in front of an error, keeping its kinds. */
export const wrap = (doing: string, e: unknown, kinds: Kind | readonly Kind[] = []): Fault => new Fault(`${doing}: ${text(e)}`, kinds, e)

/** The error itself and everything that caused it. */
export function* chain(e: unknown): Generator<unknown> {
  if (e === undefined || e === null) return
  yield e
  if (e instanceof AggregateError) for (const x of e.errors) yield* chain(x)
  if (e instanceof Error) yield* chain(e.cause)
}

export function isKind(e: unknown, kind: Kind): boolean {
  for (const x of chain(e)) if (x instanceof Fault && x.kinds.includes(kind)) return true
  return false
}

/** One error for several, or undefined if there is none. */
export function join(...errors: unknown[]): Error | undefined {
  const real = errors.filter(e => e !== undefined && e !== null)
  if (real.length === 0) return undefined
  if (real.length === 1 && real[0] instanceof Error) return real[0]
  return new AggregateError(real, real.map(text).join('\n'))
}

/** Runs fn and returns what it threw. */
export async function attempt(fn: () => unknown): Promise<unknown> {
  try {
    await fn()
  } catch (e) {
    return e
  }
}
