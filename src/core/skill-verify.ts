/**
 * Scoring a replay of a draft skill. Pure functions, no I/O.
 *
 * The question a replay answers is narrow and measurable: can a model that is handed this procedure follow it, and does
 * following it go wrong? It runs the task the draft came from with and without the draft's text, then compares what the
 * traces show. It does not judge the quality of the output, and a pass is not a claim that the skill is better than no
 * skill: the efficiency figures are reported, and they decide nothing. A person still reads the draft and approves it.
 */
import { meaningfulSteps, type TracedCall } from './skill-draft.js';

/** A with-skill run must reproduce at least this share of the draft's steps, in order. */
export const ADHERENCE_PASS = 0.8;

export interface ReplayRun {
  state: string;
  calls: readonly TracedCall[];
  /** Input plus output tokens the runner reported, when it reported any. */
  tokens?: number;
  /** What the run answered, for a judge to read. */
  output?: string;
}

/** Which of two answers a judge preferred. */
export type Preference = 'first' | 'second' | 'tie';
export interface JudgeInput {
  task: string;
  first: string;
  second: string;
}
export type Judge = (input: JudgeInput) => Promise<Preference>;
export type PairWinner = 'skilled' | 'baseline' | 'tie';

export interface JudgeSummary {
  /** Pairs the judge read: a run without the draft and the run with it, both succeeded and both with an answer. */
  pairs: number;
  skilled: number;
  baseline: number;
  tie: number;
  /** Pairs left unjudged because a run failed or had no answer. */
  skipped: number;
}

export interface ArmSummary {
  runs: number;
  succeeded: number;
  /** Mean share of the draft's steps reproduced in order, 0 to 1. */
  adherence: number;
  /** Mean number of meaningful tool calls per run. */
  calls: number;
  /** Mean tokens per run; undefined when no run reported any. */
  tokens?: number;
}

export type Verdict = 'pass' | 'fail' | 'inconclusive';

export interface Verification {
  verdict: Verdict;
  reasons: string[];
  withSkill: ArmSummary;
  baseline: ArmSummary;
  /** Present when a judge read the answers. */
  judged?: JudgeSummary;
}

/** Longest common subsequence length: how many steps appear, in order, among the calls (skipped steps cost, order is kept). */
export function lcsLength(steps: readonly string[], calls: readonly string[]): number {
  const table: number[][] = Array.from({ length: steps.length + 1 }, () => new Array<number>(calls.length + 1).fill(0));
  for (let i = 1; i <= steps.length; i += 1) {
    for (let j = 1; j <= calls.length; j += 1) {
      table[i]![j] = steps[i - 1] === calls[j - 1] ? table[i - 1]![j - 1]! + 1 : Math.max(table[i - 1]![j]!, table[i]![j - 1]!);
    }
  }
  return table[steps.length]![calls.length]!;
}

/** Share of `steps` that the run reproduced in order. A draft with no steps is a caller's bug, not a perfect score. */
export function adherenceOf(steps: readonly string[], run: ReplayRun): number {
  if (steps.length === 0) throw new Error('a draft with no steps cannot be scored');
  return lcsLength(steps, meaningfulSteps(run.calls)) / steps.length;
}

const mean = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;

export function summarizeArm(steps: readonly string[], runs: readonly ReplayRun[]): ArmSummary {
  if (runs.length === 0) throw new Error('an arm needs at least one run');
  const tokens = runs.map(run => run.tokens).filter((value): value is number => value !== undefined);
  return {
    runs: runs.length,
    succeeded: runs.filter(run => run.state === 'succeeded').length,
    adherence: mean(runs.map(run => adherenceOf(steps, run))),
    calls: mean(runs.map(run => run.calls.filter(call => call.tool !== 'finish' && call.tool !== 'report_progress' && call.tool !== 'unknown').length)),
    ...(tokens.length > 0 && { tokens: mean(tokens) })
  };
}

const pct = (value: number): string => `${Math.round(value * 100)}%`;
const num = (value: number): string => (Number.isInteger(value) ? String(value) : value.toFixed(1));

export function verify(steps: readonly string[], baseline: readonly ReplayRun[], withSkill: readonly ReplayRun[]): Verification {
  const base = summarizeArm(steps, baseline);
  const skilled = summarizeArm(steps, withSkill);
  const reasons: string[] = [];

  let verdict: Verdict;
  if (skilled.succeeded < skilled.runs) {
    reasons.push(`${skilled.runs - skilled.succeeded} of ${skilled.runs} runs with the draft did not succeed.`);
    if (base.succeeded === base.runs) {
      verdict = 'fail';
      reasons.push('Every run without it succeeded, so the draft made the task worse.');
    } else {
      verdict = 'inconclusive';
      reasons.push(`${base.runs - base.succeeded} of ${base.runs} runs without it also failed: the task is unreliable, so the replay cannot tell the draft from the task.`);
    }
  } else if (skilled.adherence >= ADHERENCE_PASS) {
    verdict = 'pass';
    reasons.push(`Every run with the draft succeeded and reproduced ${pct(skilled.adherence)} of its steps in order (at least ${pct(ADHERENCE_PASS)} is a pass).`);
  } else {
    verdict = 'fail';
    reasons.push(`Runs with the draft succeeded but reproduced only ${pct(skilled.adherence)} of its steps in order (at least ${pct(ADHERENCE_PASS)} is a pass): a model handed this procedure did not follow it.`);
  }

  reasons.push(`Calls per run: ${num(skilled.calls)} with the draft, ${num(base.calls)} without. Reported only; it decides nothing.`);
  if (skilled.tokens !== undefined && base.tokens !== undefined) {
    reasons.push(`Tokens per run: ${num(Math.round(skilled.tokens))} with the draft, ${num(Math.round(base.tokens))} without. Reported only; it decides nothing.`);
  }
  if (skilled.runs < 3) reasons.push(`Only ${skilled.runs} run${skilled.runs === 1 ? '' : 's'} per arm: a model varies between runs, so treat this as weak evidence (--runs raises it).`);

  return { verdict, reasons, withSkill: skilled, baseline: base };
}

/**
 * Which of two answers is better, asked twice with the order swapped. A model judge tends to prefer whichever answer it
 * reads first (or last); a verdict that flips with the order is that bias and nothing else, so it counts as a tie.
 */
export async function judgePair(judge: Judge, task: string, baselineOutput: string, skilledOutput: string): Promise<PairWinner> {
  const skilledFirst = await judge({ task, first: skilledOutput, second: baselineOutput });
  const baselineFirst = await judge({ task, first: baselineOutput, second: skilledOutput });
  const a: PairWinner = skilledFirst === 'first' ? 'skilled' : skilledFirst === 'second' ? 'baseline' : 'tie';
  const b: PairWinner = baselineFirst === 'first' ? 'baseline' : baselineFirst === 'second' ? 'skilled' : 'tie';
  return a === b ? a : 'tie';
}

/**
 * Adds what a judge made of the answers. It can only make a verdict worse: a pass becomes a fail when the answers
 * without the draft won more pairs than the answers with it, which catches a draft a model can follow that still hurts
 * the result. It never turns a fail or an inconclusive into a pass, because a model's opinion must not be able to
 * certify a draft, only to flag one.
 */
export function applyJudge(result: Verification, summary: JudgeSummary): Verification {
  const reasons = [...result.reasons];
  let verdict = result.verdict;
  if (summary.pairs === 0) {
    reasons.push(`The judge read no answers: ${summary.skipped} pair(s) had a run that failed or gave no answer.`);
  } else {
    reasons.push(
      `The judge (each pair read twice with the order swapped; a verdict that flips is a tie) preferred the answer with the draft in ${summary.skilled} of ${summary.pairs} pair(s), the answer without it in ${summary.baseline}, and found ${summary.tie} equal${summary.skipped > 0 ? `; ${summary.skipped} more had a run that failed or gave no answer` : ''}.`
    );
    if (verdict === 'pass' && summary.baseline > summary.skilled) {
      verdict = 'fail';
      reasons.push('Because the judge preferred the answers without the draft more often, the draft is a fail: a model can follow it, and it still made the result worse.');
    }
  }
  return { ...result, verdict, reasons, judged: summary };
}

/** One line for the draft's frontmatter, so the reviewer sees the numbers next to the verdict. */
export function replayLine(result: Verification): string {
  const { withSkill: skilled, baseline: base } = result;
  const tokens = skilled.tokens !== undefined && base.tokens !== undefined ? `; tokens ${num(Math.round(skilled.tokens))} vs ${num(Math.round(base.tokens))}` : '';
  const judge = result.judged === undefined ? '' : `; judge: draft preferred ${result.judged.skilled}, without ${result.judged.baseline}, equal ${result.judged.tie} of ${result.judged.pairs} pair(s)`;
  return `${skilled.runs} run(s) per arm; with draft: ${skilled.succeeded}/${skilled.runs} succeeded, adherence ${pct(skilled.adherence)}, calls ${num(skilled.calls)}; without: ${base.succeeded}/${base.runs} succeeded, calls ${num(base.calls)}${tokens}${judge}`;
}
