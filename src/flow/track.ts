import {isSet, isWaiting, NEVER, type Mode, type State, type Step, type Task} from './types.ts'

/**
 * A stretch of a task's line on the graph. Its height is a station: 0 asked for, 1 assessed, 2 tests written and
 * waiting for approval, 3 implemented, 4 gate passed, 5 reviewed and waiting for the merge, 6 merged.
 */
export interface Leg {
  /** go: work, wait: stood still, held: waits for the user now, back: sent back. */
  Kind: 'go' | 'wait' | 'held' | 'back'
  From: number
  To: number
  Start: Date
  /** NEVER for a stretch that has not ended. */
  End: Date
}

/** The station that each kind of work leads to. It begins one before. */
const GOALS: Partial<Record<State, number>> = {
  ASSESSING: 1, WRITING_TESTS: 2, IMPLEMENTING: 3, GATING: 4, UPDATING_BASE: 4, REVIEWING: 5, MERGING: 6, PUSHING: 6,
}
const PAUSE = 30_000

/** Draws the line of t from its steps, which are in the order they were made. */
export function track(t: Task, mode: Mode, all: readonly Step[]): Leg[] {
  const legs: Leg[] = []
  let pos = 0
  let at = t.CreatedAt
  const add = (Kind: Leg['Kind'], to: number, End: Date) => {
    legs.push({Kind, From: pos, To: to, Start: at, End})
    pos = to
    if (isSet(End)) at = End
  }
  const move = (to: number) => { // takes no time
    if (to < pos) add('back', to, at)
    else if (to > pos) add('go', to, at)
  }
  const steps = all.filter(s => (s.Engine !== '' || s.Role === 'gate') && GOALS[s.State] !== undefined)
  for (let i = 0; i < steps.length; ) {
    const s = steps[i]!
    let end = at
    let failed = false
    for (let x = steps[i]; x && x.State === s.State && x.Version === s.Version && x.Round === s.Round; x = steps[++i]) {
      if (x.EndedAt > end) end = x.EndedAt
      failed = x.Error !== ''
    }
    // The gate is recorded when it ends.
    if (s.Role !== 'gate' && s.StartedAt.getTime() - at.getTime() > PAUSE) add('wait', pos, s.StartedAt)
    // Short, and what came before was the user's time.
    else if ((s.State === 'MERGING' || s.State === 'PUSHING') && end > at) add('wait', pos, end)
    const goal = GOALS[s.State]!
    move(goal - 1)
    add('go', failed ? goal - 0.4 : goal, end)
  }
  if (t.State === 'DONE') {
    if (mode !== 'investigate') move(6)
  } else if (t.State === 'CANCELLED') {
    if (t.UpdatedAt > at) add('wait', pos, t.UpdatedAt)
  } else if (isWaiting(t.State)) {
    if (t.State === 'AWAITING_APPROVAL') move(2)
    else if (t.State === 'AWAITING_MERGE') move(5)
    add('held', pos, NEVER)
  } else {
    const goal = GOALS[t.State] ?? 0
    if (t.UpdatedAt.getTime() - at.getTime() > PAUSE) add('wait', pos, t.UpdatedAt)
    move(goal - 1)
    add('go', goal - 0.4, NEVER)
  }
  return legs
}
