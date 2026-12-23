import type {ProjectConfig} from '../config.ts'
import {Fault, text, wrap} from '../errors.ts'
import type {Schema} from '../schema.ts'
import {decodeStrict, enc, resultOf, runJSON, type Engine} from './engine.ts'
import {overlooked, raise, type Learned} from './learn.ts'
import {
  assessmentSchema, block, challengerAgainPrompt, challengerPrompt, challengeSchema, diffBlock, evaluatorFeedbackPrompt, evaluatorPrompt,
  evaluatorRejectedPrompt, evaluatorRevisePrompt, objectionFields, splitPrompt, splitSchema,
} from './prompts.ts'
import {
  applyHardRules, chooseMode, mergeDisputes, rank, risks, sizes, splitProblem, validateAssessment, verifyAssessment, verifyObjections,
} from './rules.ts'
import {hashOf, type Doc} from './store.ts'
import {newStep, newVersion, type Assessment, type Objection, type Step, type Task, type Version} from './types.ts'
import type {FileDiff} from './workspace.ts'

const MAX_CHALLENGES = 2

/** One assessment. feedback, reason, previous and actualDiff are set when a task is assessed again. */
export interface AssessInput {
  task: Task
  project: ProjectConfig
  dir: string
  /** The user's own words. */
  feedback?: string
  /** Why the program or the worker asked for it. */
  reason?: string
  previous?: Assessment
  actualDiff?: FileDiff[]
  /** Everything changed on the branch, also tests. */
  actualPaths?: string[]
  /** That the user has switched on for the repository. */
  rules?: Doc<Learned>[]
  /** Milliseconds for each question, including its one retry; 0 means only the signal does. */
  stepTimeout?: number
}

/** The challenger's answer. */
export interface Challenge { objections: Objection[] }

/** Rejects blocking objections that mergeDisputes could not apply. */
export function validateChallenge(c: Challenge): void {
  for (const o of c.objections) {
    if (!objectionFields.includes(o.field)) throw new Fault(`未知字段 ${JSON.stringify(o.field)}`)
    if (o.blocking && ((o.field === 'size' && rank(sizes, o.suggest) < 0) || (o.field === 'risk' && rank(risks, o.suggest) < 0)))
      throw new Fault(`${o.field} 的建议值无效: ${JSON.stringify(o.suggest)}`)
  }
}

/** Only the plan, so that a late split cannot change the rest of the assessment. */
export interface SplitAnswer { split_plan: string[] }

export function validateSplitAnswer(s: SplitAnswer): void {
  const p = splitProblem(s.split_plan)
  if (p !== '') throw new Fault(p)
}

/** What a structured answer has to look like. */
export interface Answer<T> { schema: Schema; validate?: (v: T) => void }

/** An engine that appends a step for each of its runs. step holds the fields that do not change, answer is for runs by runJSON. */
export function recorder<T>(e: Engine, answer: Answer<T> | undefined, step: Partial<Step>, steps: Step[]): Engine {
  return {
    name: e.name,
    async run(signal, req) {
      const s = newStep({...step, Role: req.role, Engine: e.name, InputDigest: hashOf(req.prompt), StartedAt: new Date()})
      const keep = (r: ReturnType<typeof resultOf>, error = '') => {
        s.EndedAt = new Date()
        s.Error = error
        if (r) Object.assign(s, {Output: r.json === undefined ? r.text : JSON.stringify(r.json), CostUSD: r.costUSD, CostKnown: r.costKnown})
        steps.push(s)
      }
      try {
        const r = await e.run(signal, req)
        let error = ''
        if (answer) {
          try { // runJSON makes the same check but does not report why it asked again
            decodeStrict(r.json, answer.schema, answer.validate)
          } catch (bad) {
            error = `回答不合格: ${text(bad)}`
          }
        }
        keep(r, error)
        return r
      } catch (failure) {
        keep(resultOf(failure), text(failure))
        throw failure
      }
    },
  }
}

/** Runs one fresh read-only session and appends a step for each engine run. */
async function ask<T>(
  signal: AbortSignal, e: Engine, given: AssessInput, role: string, prompt: string, answer: Answer<T>, round: number, steps: Step[],
): Promise<T> {
  const rec = recorder(e, answer, {TaskID: given.task.ID, Version: given.task.Version, Round: round, State: 'ASSESSING'}, steps)
  return (await runJSON(signal, rec, {role, dir: given.dir, prompt, timeout: given.stepTimeout}, answer.schema, answer.validate)).value
}

/**
 * Evaluates a request, has it challenged at most twice and applies the program rules last. Every engine run is added to
 * steps, also before an error. applied are the user's rules that had a say.
 */
export async function assess(
  signal: AbortSignal, evaluator: Engine, challenger: Engine, given: AssessInput, steps: Step[],
): Promise<{version: Version; applied: Doc<Learned>[]}> {
  const {task, dir, feedback = '', reason: why = '', previous, actualDiff = [], actualPaths = [], rules = []} = given
  let request = block('request', '用户的需求', task.Request)
  if (feedback !== '') request += block('feedback', '用户的意见', feedback) // it amends the request, so the challenger sees it too
  // Not the user's word, so the challenger does not get it.
  const reason = why === '' ? '' : block('reason', '程序或实现者要求重新评估的原因，不是用户的意见', why)
  let base = evaluatorPrompt + request + reason
  if (feedback !== '' || why !== '' || previous || actualDiff.length > 0) {
    base += `\n\n${evaluatorFeedbackPrompt}`
    if (previous) base += block('previous_assessment', '上一次的评估', enc(previous))
    if (actualDiff.length > 0) base += diffBlock('actual_diff', '实际改动', actualDiff)
  }

  let a = await evaluate(signal, evaluator, given, base, 1, steps)
  const v = newVersion(task.ID, task.Version)
  for (let round = 1; ; round++) {
    let prompt = challengerPrompt + request + block('assessment', '要检查的评估', enc(a))
    if (round > 1) prompt += `\n\n${challengerAgainPrompt}${block('objections', '你上一轮的异议', enc(v.Rounds[round - 2]))}`
    let c: Challenge
    try {
      c = await ask(signal, challenger, given, 'challenger', prompt, {schema: challengeSchema, validate: validateChallenge}, round, steps)
    } catch (e) {
      throw wrap('检查评估失败', e)
    }
    const objections = verifyObjections(dir, c.objections)
    v.Rounds.push(objections)
    const blocking = objections.filter(o => o.blocking)
    if (blocking.length === 0) break
    if (round === MAX_CHALLENGES) {
      v.Disputes = blocking
      break
    }
    const revise = `${base}\n\n${evaluatorRevisePrompt}` + block('assessment', '你的评估', enc(a)) + block('objections', '对评估的异议', enc(objections))
    a = await evaluate(signal, evaluator, given, revise, round + 1, steps)
  }

  a = mergeDisputes(a, v.Disputes)
  const raised = raise(rules, `${task.Request}\n${feedback}`, a) // before the plan for a split, which a larger size may need
  a = raised.assessment
  if (a.size === 'L' && a.type !== 'investigation' && a.split_plan.length === 0) { // raised by a dispute or a rule
    const open = v.Disputes.length > 0 ? v.Disputes : null // the prompt has always said null for none
    const prompt = splitPrompt + request + reason + block('assessment', '评估', enc(a)) + block('objections', '没有解决的异议', enc(open))
    try {
      const s = await ask(signal, evaluator, given, 'evaluator', prompt, {schema: splitSchema, validate: validateSplitAnswer}, MAX_CHALLENGES, steps)
      a.split_plan = s.split_plan
    } catch (e) {
      throw wrap('补充拆分方案失败', e)
    }
  }
  // What is really changed already counts too, as in the gate, which would otherwise send the task back again.
  const paths = [...a.allow, ...actualPaths, ...a.files.map(f => f.path)]
  const {risk, hits} = applyHardRules(given.project, `${task.Request}\n${feedback}\n${why}`, paths, a.risk)
  v.Assessment = {...a, risk}
  v.RuleHits = [...hits, ...raised.hits.map(h => `经验：${h.Value.Why}`)]
  v.Mode = chooseMode(v.Assessment)
  return {version: v, applied: raised.hits}
}

/** Returns an assessment whose claims exist in the repository; a bad one is sent back once. */
async function evaluate(signal: AbortSignal, e: Engine, given: AssessInput, prompt: string, round: number, steps: Step[]): Promise<Assessment> {
  let next = prompt
  for (let first = true; ; first = false) {
    let a: Assessment
    try {
      a = await ask(signal, e, given, 'evaluator', next, {schema: assessmentSchema, validate: validateAssessment}, round, steps)
    } catch (err) {
      throw wrap('评估失败', err)
    }
    const found = verifyAssessment(given.dir, a)
    // Only a reminder, so it cannot make the assessment fail.
    if (first) found.push(...overlooked(given.rules ?? [], given.dir, `${given.task.Request}\n${given.feedback ?? ''}`, a))
    if (found.length === 0) return a
    const problems = found.join('\n')
    const err = new Fault(`评估没有通过程序核对: ${problems}`)
    steps.at(-1)!.Error = err.message
    if (!first) throw err
    next = `${prompt}\n\n${evaluatorRejectedPrompt}` + block('rejected_assessment', '没有通过核对的评估', enc(a)) +
      block('problems', '程序发现的问题', problems)
  }
}
