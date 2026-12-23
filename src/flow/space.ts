import {statfsSync} from 'node:fs'
import {Fault} from '../errors.ts'

const GB = 2 ** 30
/** Below warn the user is told, below stop nothing new begins. In bytes. */
export const room = {warn: 5 * GB, stop: GB}

/** The free bytes of the disk that has dir. Tests replace it. */
export const volume = {
  free(dir: string): number {
    const s = statfsSync(dir)
    return s.bavail * s.bsize
  },
}

/** The free bytes at dir, Infinity if they cannot be read: that must not keep anybody from working. */
export function freeAt(dir: string): number {
  try {
    return volume.free(dir)
  } catch {
    return Infinity
  }
}

export const sizeText = (bytes: number): string => (bytes >= 10 * GB ? `${Math.round(bytes / GB)} GB` : `${(bytes / GB).toFixed(1)} GB`)

/** Throws if there is too little space at dir to begin something new. */
export function needSpace(dir: string): void {
  const free = freeAt(dir)
  if (free < room.stop) throw new Fault(`磁盘只剩 ${sizeText(free)} 了，先腾出一些空间，再开新的`, 'input')
}
