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

/** One line for the draft's frontmatter, so the reviewer sees the numbers next to the verdict. */
export function replayLine(result: Verification): string {
  const { withSkill: skilled, baseline: base } = result;
  const tokens = skilled.tokens !== undefined && base.tokens !== undefined ? `; tokens ${num(Math.round(skilled.tokens))} vs ${num(Math.round(base.tokens))}` : '';
  return `${skilled.runs} run(s) per arm; with draft: ${skilled.succeeded}/${skilled.runs} succeeded, adherence ${pct(skilled.adherence)}, calls ${num(skilled.calls)}; without: ${base.succeeded}/${base.runs} succeeded, calls ${num(base.calls)}${tokens}`;
}
