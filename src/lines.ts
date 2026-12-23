export interface Line {
  line: string
  /** It was over the limit, and is not given. */
  long: boolean
  /** Nothing follows. */
  end: boolean
}

/** Reads lines from a stream, such as stdin. max is in bytes. */
export class Lines {
  readonly #input: AsyncIterator<Uint8Array>
  readonly #max: number
  #rest: Uint8Array = new Uint8Array()

  constructor(input: AsyncIterable<Uint8Array>, max = Infinity) {
    this.#input = input[Symbol.asyncIterator]()
    this.#max = max
  }

  async next(): Promise<Line> {
    const parts: Uint8Array[] = []
    let size = 0
    for (let part = this.#rest; ; ) {
      const i = part.indexOf(10)
      const piece = i < 0 ? part : part.subarray(0, i)
      size += piece.length
      if (size <= this.#max) parts.push(piece)
      else parts.length = 0
      const more = i < 0 ? await this.#input.next() : undefined
      if (!more || more.done) {
        this.#rest = i < 0 ? new Uint8Array() : part.subarray(i + 1)
        return {line: size > this.#max ? '' : Buffer.concat(parts).toString(), long: size > this.#max, end: more !== undefined}
      }
      part = more.value
    }
  }
}
