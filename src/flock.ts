import {dlopen, FFIType} from 'bun:ffi'
import {closeSync, openSync} from 'node:fs'

const {symbols: libc} = dlopen(process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6', {
  flock: {args: [FFIType.i32, FFIType.i32], returns: FFIType.i32},
})
const SHARED = 1
const EXCLUSIVE = 2
const NON_BLOCKING = 4
const UNLOCK = 8

/** Takes the lock on a file, or returns undefined if somebody else has it. The same locks as flock(2) in any language. */
export function tryLock(path: string, shared = false): (() => void) | undefined {
  const fd = openSync(path, 'a+', 0o600)
  if (libc.flock(fd, (shared ? SHARED : EXCLUSIVE) | NON_BLOCKING) !== 0) {
    closeSync(fd)
    return undefined
  }
  return () => {
    // Closing alone would leave the lock to a child process that is just being started and still has the descriptor.
    libc.flock(fd, UNLOCK)
    closeSync(fd)
  }
}
