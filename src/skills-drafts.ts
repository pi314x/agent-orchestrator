import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EventLog } from './core/events.js';
import type { JobRecord, JobStore } from './core/jobs.js';
import type { JobScheduler } from './core/scheduler.js';
import {
  SKILL_NAME,
  approvedText,
  distillSkill,
  meaningfulSteps,
  parseSkillFile,
  renderSkill,
  withVerification,
  type TracedCall
} from './core/skill-draft.js';
import { applyJudge, judgePair, replayLine, verify, type JudgeInput, type JudgeSummary, type Preference, type ReplayRun, type Verification } from './core/skill-verify.js';

/** The most trace events one query returns; a job with more calls than this is cut off, and the caller is told. */
export const TRACE_LIMIT = 1000;

export interface DraftDeps {
  jobs: Pick<JobStore, 'get'>;
  events: Pick<EventLog, 'query'>;
}

/** Drafts sit inside the catalog directory but in a subdirectory, which skills-router never reads: only approval serves one. */
export const draftsDir = (skillsDir: string): string => join(skillsDir, '.drafts');

export type DraftResult = { ok: true; name: string; path: string; calls: number; truncated: boolean } | { ok: false; reason: string };

export async function draftFromJob(deps: DraftDeps, jobId: string, skillsDir: string): Promise<DraftResult> {
  const job = await deps.jobs.get(jobId);
  if (job === undefined) return { ok: false, reason: `no job ${jobId}.` };

  const events = await deps.events.query({ jobId, types: ['job.tool_call'], limit: TRACE_LIMIT });
  const calls = events.map(event => ({ tool: String(event.payload['tool']), ok: event.payload['ok'] === true }));
  const result = distillSkill({ jobId: job.id, state: job.state, instruction: job.instruction, calls });
  if (!result.ok) return result;

  const directory = draftsDir(skillsDir);
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${result.draft.name}.md`);
  try {
    await writeFile(path, renderSkill(result.draft, { asDraft: true }), { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return { ok: false, reason: `a draft named ${result.draft.name} already exists; approve or reject it first.` };
    }
    throw error;
  }
  return { ok: true, name: result.draft.name, path, calls: calls.length, truncated: events.length >= TRACE_LIMIT };
}

export interface DraftSummary {
  name: string;
  description: string;
  sourceJob: string;
  /** `false` (never replayed), `pass`, `fail` or `inconclusive`. */
  verified: string;
  /** The replay's numbers on one line, empty when it was never replayed. */
  replay: string;
}

export async function listDrafts(skillsDir: string): Promise<DraftSummary[]> {
  let files: string[];
  try {
    files = (await readdir(draftsDir(skillsDir))).filter(file => file.endsWith('.md')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const drafts: DraftSummary[] = [];
  for (const file of files) {
    const { meta } = parseSkillFile(await readFile(join(draftsDir(skillsDir), file), 'utf8'));
    drafts.push({
      name: file.slice(0, -3),
      description: meta.get('description') ?? '',
      sourceJob: meta.get('source_job') ?? '',
      verified: meta.get('verified') ?? 'false',
      replay: meta.get('replay') ?? ''
    });
  }
  return drafts;
}

const checkName = (name: string): string | undefined => (SKILL_NAME.test(name) ? undefined : `"${name}" is not a skill name (lowercase letters, digits and hyphens).`);

export type ActionResult = { ok: true; path: string } | { ok: false; reason: string };
export type ApproveResult = { ok: true; path: string; verified: string } | { ok: false; reason: string };

/**
 * The review gate: a draft becomes a served skill only here, by a person running the command. The draft-only keys are
 * dropped, and an existing skill of the same name is never overwritten. A draft whose replay failed is refused unless
 * the person forces it; one that was never replayed, or whose replay was inconclusive, is allowed and reported as such.
 */
export async function approveDraft(skillsDir: string, name: string, options: { force?: boolean } = {}): Promise<ApproveResult> {
  const invalid = checkName(name);
  if (invalid !== undefined) return { ok: false, reason: invalid };
  const draft = join(draftsDir(skillsDir), `${name}.md`);
  let text: string;
  try {
    text = await readFile(draft, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, reason: `no draft named ${name}.` };
    throw error;
  }
  const { meta } = parseSkillFile(text);
  const verified = meta.get('verified') ?? 'false';
  if (verified === 'fail' && options.force !== true) {
    return { ok: false, reason: `the replay of ${name} failed (${meta.get('replay') ?? 'no details'}). Read the draft, or approve it anyway with --force.` };
  }
  const served = join(skillsDir, `${name}.md`);
  try {
    await writeFile(served, approvedText(text), { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { ok: false, reason: `${name}.md already exists in the catalog; it is not overwritten.` };
    throw error;
  }
  await unlink(draft);
  return { ok: true, path: served, verified };
}

export interface ReplayDeps extends DraftDeps {
  scheduler: Pick<JobScheduler, 'submit' | 'wait'>;
}

export interface VerifyOptions {
  /** Jobs per arm: with the draft and without it. */
  runs: number;
  timeoutMs: number;
  /**
   * Reads each pair of answers (a run without the draft, the run with it) and says which is better. Asked only when the
   * checks already pass, because a pass is the only verdict a judge can change, and it can only make it a fail.
   */
  judge?: (input: JudgeInput, source: JobRecord) => Promise<Preference>;
}

export type VerifyResult = { ok: true; verification: Verification; replay: string } | { ok: false; reason: string };

const traceOf = async (deps: DraftDeps, jobId: string): Promise<TracedCall[]> =>
  (await deps.events.query({ jobId, types: ['job.tool_call'], limit: TRACE_LIMIT })).map(event => ({
    tool: String(event.payload['tool']),
    ok: event.payload['ok'] === true
  }));

const tokensOf = (job: JobRecord): number | undefined =>
  job.usage?.inputTokens === undefined && job.usage?.outputTokens === undefined ? undefined : (job.usage?.inputTokens ?? 0) + (job.usage?.outputTokens ?? 0);

/**
 * Replays the task a draft came from, `runs` times without the draft and `runs` times with its text added to the
 * instruction, as the same agent for the same owner with the same grants, and writes the verdict into the draft.
 *
 * This runs real jobs: it spends the runner's tokens and repeats whatever the task's tools do. Tracing must be on in
 * `deps` (the CLI turns it on), because the scoring reads the trace of each replay.
 */
export async function verifyDraft(deps: ReplayDeps, skillsDir: string, name: string, options: VerifyOptions): Promise<VerifyResult> {
  const invalid = checkName(name);
  if (invalid !== undefined) return { ok: false, reason: invalid };
  const path = join(draftsDir(skillsDir), `${name}.md`);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, reason: `no draft named ${name}.` };
    throw error;
  }

  const { meta, body } = parseSkillFile(text);
  const sourceId = meta.get('source_job');
  const source = sourceId === undefined ? undefined : await deps.jobs.get(sourceId);
  if (source === undefined) return { ok: false, reason: `the job this draft came from (${sourceId ?? 'none recorded'}) no longer exists, so there is nothing to replay.` };
  const steps = meaningfulSteps(await traceOf(deps, source.id));
  if (steps.length === 0) return { ok: false, reason: 'the source job has no traced steps to score a replay against.' };

  const withDraft = `${source.instruction}\n\nA procedure that worked on a similar task is below. Follow it where it fits.\n\n${body.trim()}`;
  const submit = (instruction: string) =>
    deps.scheduler.submit({
      ownerId: source.ownerId,
      backend: 'local',
      agentId: source.agentId,
      agentSnapshot: source.agentSnapshot,
      instruction,
      ...(source.context !== undefined && { context: source.context }),
      ...(source.outputSchema !== undefined && { outputSchema: source.outputSchema }),
      ...(source.timeoutSec !== undefined && { timeoutSec: source.timeoutSec })
    });

  const baselineJobs: JobRecord[] = [];
  const skilledJobs: JobRecord[] = [];
  for (let run = 0; run < options.runs; run += 1) {
    baselineJobs.push(await submit(source.instruction));
    skilledJobs.push(await submit(withDraft));
  }
  await deps.scheduler.wait([...baselineJobs, ...skilledJobs].map(job => job.id), 'all', options.timeoutMs);

  const collect = async (jobs: readonly JobRecord[]): Promise<ReplayRun[]> => {
    const runs: ReplayRun[] = [];
    for (const submitted of jobs) {
      const job = (await deps.jobs.get(submitted.id)) ?? submitted;
      const tokens = tokensOf(job);
      runs.push({
        state: job.state,
        calls: await traceOf(deps, job.id),
        ...(tokens !== undefined && { tokens }),
        ...(job.resultText !== undefined && job.resultText !== '' && { output: job.resultText })
      });
    }
    return runs;
  };
  const baseline = await collect(baselineJobs);
  const skilled = await collect(skilledJobs);
  if ([...baseline, ...skilled].every(run => run.calls.length === 0)) {
    return {
      ok: false,
      reason: 'no tool calls were traced in any replay, so there is nothing to score: the replays made no tool calls or failed before making any (the mock runner makes none), or tracing was off.'
    };
  }

  let verification = verify(steps, baseline, skilled);
  if (options.judge !== undefined) {
    const judge = options.judge;
    if (verification.verdict !== 'pass') {
      verification = { ...verification, reasons: [...verification.reasons, 'The judge was not asked: it can only downgrade a pass, and this is not one.'] };
    } else {
      const summary: JudgeSummary = { pairs: 0, skilled: 0, baseline: 0, tie: 0, skipped: 0 };
      try {
        for (let run = 0; run < baseline.length; run += 1) {
          const without = baseline[run];
          const with_ = skilled[run];
          if (without?.state !== 'succeeded' || with_?.state !== 'succeeded' || without.output === undefined || with_.output === undefined) {
            summary.skipped += 1;
            continue;
          }
          const winner = await judgePair((input) => judge(input, source), source.instruction, without.output, with_.output);
          summary.pairs += 1;
          summary[winner] += 1;
        }
        verification = applyJudge(verification, summary);
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        verification = { ...verification, reasons: [...verification.reasons, `The judge failed (${why}), so the verdict comes from the checks alone.`] };
      }
    }
  }
  const replay = replayLine(verification);
  await writeFile(path, withVerification(text, verification.verdict, replay), 'utf8');
  return { ok: true, verification, replay };
}

export async function rejectDraft(skillsDir: string, name: string): Promise<ActionResult> {
  const invalid = checkName(name);
  if (invalid !== undefined) return { ok: false, reason: invalid };
  const draft = join(draftsDir(skillsDir), `${name}.md`);
  try {
    await unlink(draft);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, reason: `no draft named ${name}.` };
    throw error;
  }
  return { ok: true, path: draft };
}
