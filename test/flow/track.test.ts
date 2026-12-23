import {expect, test} from 'bun:test'
import {ROLE} from '../../src/flow/history.ts'
import {track} from '../../src/flow/track.ts'
import {isSet, newStep, newTask, type Mode, type State, type Step} from '../../src/flow/types.ts'

const zero = new Date(2026, 11, 22, 9).getTime()
const min = (m: number): Date => new Date(zero + m * 60_000)
const minutes = (d: Date): number => (d.getTime() - zero) / 60_000

function step(State: State, Round: number, from: number, to: number, Error = ''): Step {
  const s = newStep({State, Round, Engine: 'claude', Error, StartedAt: min(from), EndedAt: min(to)})
  return State === 'GATING' || State === 'MERGING' ? {...s, Engine: '', Role: ROLE.gate, StartedAt: s.EndedAt} : s
}
const note = newStep({State: 'GATING', Role: ROLE.rework, StartedAt: min(41), EndedAt: min(41)})
const begun = [step('ASSESSING', 0, 0, 5), step('ASSESSING', 0, 5, 8), step('WRITING_TESTS', 0, 8, 12)]
const worked = [
  ...begun, step('IMPLEMENTING', 0, 30, 40), step('GATING', 0, 40, 41, 'failed'), note, step('IMPLEMENTING', 1, 41, 50), step('GATING', 1, 50, 52),
  step('REVIEWING', 1, 52, 60),
]

const cases: [string, State, Mode, Step[], number, string][] = [
  ['new', 'ASSESSING', '', [], 0, 'go 0-0.6 0-'],
  ['approval', 'AWAITING_APPROVAL', 'write_review', begun, 12, 'go 0-1 0-8, go 1-2 8-12, held 2-2 12-'],
  ['working', 'IMPLEMENTING', 'write_review', begun, 30, 'go 0-1 0-8, go 1-2 8-12, wait 2-2 12-30, go 2-2.6 30-'],
  ['reworked', 'AWAITING_MERGE', 'write_review', worked, 60, 'go 0-1 0-8, go 1-2 8-12, wait 2-2 12-30, go 2-3 30-40, go 3-3.6 40-41, ' +
    'back 3.6-2 41-41, go 2-3 41-50, go 3-4 50-52, go 4-5 52-60, held 5-5 60-'],
  ['done', 'DONE', 'write_review', [...worked, step('MERGING', 1, 75, 76)], 76, 'wait 5-5 60-76, go 5-6 76-76'],
  ['no review', 'AWAITING_MERGE', 'single', worked.slice(0, -1), 52, 'go 4-5 52-52, held 5-5 52-'],
  ['stopped', 'NEEDS_YOU', '', [step('ASSESSING', 0, 0, 5, 'failed')], 5, 'go 0-0.6 0-5, held 0.6-0.6 5-'],
  ['cancelled', 'CANCELLED', '', begun, 20, 'go 0-1 0-8, go 1-2 8-12, wait 2-2 12-20'],
  ['investigate', 'DONE', 'investigate', [...begun.slice(0, 2), step('IMPLEMENTING', 0, 20, 25)], 25,
    'go 0-1 0-8, wait 1-1 8-20, go 1-2 20-20, go 2-3 20-25'],
]
for (const [name, State, mode, steps, updated, want] of cases) {
  test(`track: ${name}`, () => {
    const all = track(newTask({State, CreatedAt: min(0), UpdatedAt: min(updated)}), mode, steps)
      .map(l => `${l.Kind} ${l.From}-${l.To} ${minutes(l.Start)}-${isSet(l.End) ? minutes(l.End) : ''}`).join(', ')
    expect(all).toEndWith(want)
    if (name === 'done') expect(all).not.toContain('held')
  })
}
