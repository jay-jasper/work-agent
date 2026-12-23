import {Fault} from './errors.ts'

/** Lets n holders in at a time, in the order they came unless one is to be first. */
export class Semaphore {
  #free: number
  #queue: {enter: () => void; first: () => boolean}[] = []
  constructor(n: number) {
    this.#free = n
  }

  /** Gives a place back, to one that comes first or else to the one that has waited longest. */
  #leave(): void {
    const i = Math.max(0, this.#queue.findIndex(x => x.first()))
    const [next] = this.#queue.splice(i, 1)
    if (next) next.enter()
    else this.#free++
  }

  /** Waits for a place and returns the function that gives it back. first is asked whenever a place gets free. */
  async acquire(signal?: AbortSignal, first: () => boolean = () => false): Promise<() => void> {
    if (signal?.aborted) throw new Fault('已取消', 'cancelled', signal.reason)
    if (this.#free > 0) this.#free--
    else {
      await new Promise<void>((go, stop) => {
        const enter = () => {
          signal?.removeEventListener('abort', leave)
          go()
        }
        const leave = () => {
          this.#queue = this.#queue.filter(x => x.enter !== enter)
          stop(new Fault('已取消', 'cancelled', signal?.reason))
        }
        signal?.addEventListener('abort', leave, {once: true})
        this.#queue.push({enter, first})
      })
    }
    let held = true
    return () => {
      if (!held) return
      held = false
      this.#leave()
    }
  }

  /** Takes a place only if one is free now. */
  tryAcquire(): (() => void) | undefined {
    if (this.#free === 0) return undefined
    this.#free--
    let held = true
    return () => {
      if (!held) return
      held = false
      this.#leave()
    }
  }
}

export class Mutex extends Semaphore {
  constructor() {
    super(1)
  }

  async with<T>(fn: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal)
    try {
      return await fn()
    } finally {
      release()
    }
  }
}

/** Background work that somebody waits for at the end. Nothing that it runs may throw. */
export class Group {
  #running = new Set<Promise<void>>()

  go(fn: () => Promise<void>): void {
    const p = fn().finally(() => this.#running.delete(p))
    this.#running.add(p)
  }

  async wait(): Promise<void> {
    while (this.#running.size > 0) await Promise.allSettled(this.#running)
  }
}

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise(done => {
    if (signal?.aborted) return done()
    const end = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', end)
      done()
    }
    const timer = setTimeout(end, ms)
    signal?.addEventListener('abort', end, {once: true})
  })

/** A signal that also ends after ms; 0 adds no limit. */
export const within = (signal: AbortSignal, ms: number): AbortSignal => (ms > 0 ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : signal)

/** Reports that a signal ended because of a time limit and not because somebody stopped it. */
export const timedOut = (signal: AbortSignal): boolean => signal.aborted && signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
