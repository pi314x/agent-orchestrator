import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EventLog } from './core/events.js';
import type { JobStore } from './core/jobs.js';
import { SKILL_NAME, approvedText, distillSkill, parseSkillFile, renderSkill } from './core/skill-draft.js';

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
    drafts.push({ name: file.slice(0, -3), description: meta.get('description') ?? '', sourceJob: meta.get('source_job') ?? '' });
  }
  return drafts;
}

const checkName = (name: string): string | undefined => (SKILL_NAME.test(name) ? undefined : `"${name}" is not a skill name (lowercase letters, digits and hyphens).`);

export type ActionResult = { ok: true; path: string } | { ok: false; reason: string };

/**
 * The review gate: a draft becomes a served skill only here, by a person running the command. The draft-only keys are
 * dropped, and an existing skill of the same name is never overwritten.
 */
export async function approveDraft(skillsDir: string, name: string): Promise<ActionResult> {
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
  const served = join(skillsDir, `${name}.md`);
  try {
    await writeFile(served, approvedText(text), { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { ok: false, reason: `${name}.md already exists in the catalog; it is not overwritten.` };
    throw error;
  }
  await unlink(draft);
  return { ok: true, path: served };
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
