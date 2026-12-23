import {Fault} from './errors.ts'

/** The part of JSON Schema that the agents answer to and the config file is read with. */
export type Schema =
  | {type: 'object'; properties: Record<string, Schema>; required?: readonly string[]; additionalProperties?: false; description?: string}
  | {type: 'object'; additionalProperties: Schema; properties?: undefined; description?: string}
  | {type: 'array'; items: Schema; description?: string; default?: readonly unknown[]}
  | {type: 'string'; enum?: readonly string[]; description?: string; default?: string}
  | {type: 'integer' | 'number'; description?: string; default?: number}
  | {type: 'boolean'; description?: string; default?: boolean}

const kindOf = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)

function empty(s: Schema): unknown {
  switch (s.type) {
    case 'object':
      return s.properties ? Object.fromEntries(Object.entries(s.properties).map(([k, p]) => [k, empty(p)])) : {}
    case 'array':
      return structuredClone(s.default ?? [])
    case 'string':
      return s.default ?? ''
    case 'boolean':
      return s.default ?? false
    default:
      return s.default ?? 0
  }
}

/**
 * Checks v and returns a copy of it with the empty value for everything that is missing or null. strict refuses
 * properties that the schema does not know. Throws with the path of the first problem.
 */
export function decode<T>(s: Schema, v: unknown, strict = true, at = ''): T {
  const bad = (want: string) => new Fault(`${at || '结果'} 应该是 ${want}，实际是 ${kindOf(v)}`)
  const inside = (k: string) => (at ? `${at}.${k}` : k)
  if (v === null || v === undefined) {
    if (at === '') throw bad(s.type)
    return empty(s) as T
  }
  switch (s.type) {
    case 'object': {
      if (kindOf(v) !== 'object') throw bad('object')
      const given = v as Record<string, unknown>
      if (!s.properties) return Object.fromEntries(Object.entries(given).map(([k, x]) => [k, decode(s.additionalProperties as Schema, x, strict, inside(k))])) as T
      const known = s.properties
      if (strict) for (const k of Object.keys(given)) if (!Object.hasOwn(known, k)) throw new Fault(`不认识的字段 ${inside(k)}`)
      return Object.fromEntries(Object.entries(known).map(([k, p]) => [k, decode(p, Object.hasOwn(given, k) ? given[k] : undefined, strict, inside(k))])) as T
    }
    case 'array':
      if (!Array.isArray(v)) throw bad('array')
      return v.map((x, i) => decode(s.items, x, strict, `${at}[${i}]`)) as T
    case 'string':
      if (typeof v !== 'string') throw bad('string')
      if (s.enum && !s.enum.includes(v)) throw new Fault(`${at || '结果'} 不能是 ${JSON.stringify(v)}`)
      return v as T
    case 'boolean':
      if (typeof v !== 'boolean') throw bad('boolean')
      return v as T
    case 'integer':
      if (!Number.isSafeInteger(v)) throw bad('integer')
      return v as T
    case 'number':
      if (typeof v !== 'number' || !Number.isFinite(v)) throw bad('number')
      return v as T
  }
}
