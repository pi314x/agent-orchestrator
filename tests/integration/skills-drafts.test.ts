import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { toSnapshot } from '../../src/core/registry.js';
import type { Services } from '../../src/services.js';
import { approveDraft, draftFromJob, draftsDir, listDrafts, rejectDraft } from '../../src/skills-drafts.js';
import { closeServices, testServices } from '../helpers.js';

const FIXTURE = fileURLToPath(new URL('../fixtures/echo-mcp-server.ts', import.meta.url));
const TSX = fileURLToPath(new URL('../../node_modules/.bin/tsx', import.meta.url));

let services: Services | undefined;
const dirs: string[] = [];

afterEach(async () => {
  if (services !== undefined) await closeServices(services);
  services = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const catalog = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'skills-catalog-'));
  dirs.push(dir);
  return dir;
};

/** A real job: a granted downstream tool is called twice, then the agent finishes, with tracing on. */
async function tracedJob(options: { trace?: boolean; instruction?: string } = {}): Promise<string> {
  services = await testServices({
    config: { traceToolCalls: options.trace ?? true },
    mockScript: () => ({
      toolCalls: [
        { name: 'echo__echo', input: { text: 'first' } },
        { name: 'echo__echo', input: { text: 'second' } },
        { name: 'report_progress', input: { message: 'halfway' } },
        { name: 'finish', input: { text: 'repeated the greeting' } }
      ]
    })
  });
  await services.proxy.register({ name: 'echo', transport: { type: 'stdio', command: TSX, args: [FIXTURE] } });
  const agent = await services.agents.create({ name: 'echoer', instructions: 'Echo.', runner: 'mock', toolGrants: ['echo/echo'] });
  const job = await services.scheduler.submit({
    backend: 'local',
    agentId: agent.id,
    agentSnapshot: toSnapshot(agent),
    instruction: options.instruction ?? 'Echo the greeting back twice and confirm it'
  });
  await services.scheduler.drain();
  return job.id;
}

const deps = () => ({ jobs: services!.jobs, events: services!.events });

describe('from a traced job to a served skill', () => {
  it('drafts a succeeded job, lists the draft, and serves it only on approval', async () => {
    const jobId = await tracedJob();
    const skills = catalog();

    const drafted = await draftFromJob(deps(), jobId, skills);
    // Four traced calls: two echoes, report_progress and finish. Only the two echoes become a step.
    expect(drafted).toMatchObject({ ok: true, calls: 4, truncated: false });
    if (!drafted.ok) return;

    // A draft is not served: it sits in a subdirectory skills-router never reads, with its draft-only keys.
    expect(readdirSync(skills).filter(file => file.endsWith('.md'))).toEqual([]);
    const draftText = readFileSync(drafted.path, 'utf8');
    expect(draftText).toMatch(/^status: draft$/m);
    expect(draftText).toMatch(/^verified: false$/m);
    expect(draftText).toContain(`source_job: ${jobId}`);
    expect(draftText).toMatch(/^tools: echo__echo$/m);
    expect(draftText).toContain('2 times');
    expect(await listDrafts(skills)).toEqual([
      { name: drafted.name, description: expect.stringContaining('Echo the greeting back twice'), sourceJob: jobId, verified: 'false', replay: '' }
    ]);

    const approved = await approveDraft(skills, drafted.name);
    // Never replayed, so it is served as unverified and says so.
    expect(approved).toEqual({ ok: true, path: join(skills, `${drafted.name}.md`), verified: 'false' });
    const served = readFileSync(join(skills, `${drafted.name}.md`), 'utf8');
    expect(served).not.toMatch(/status:|source_job:|verified:/);
    expect(served).toMatch(/^tools: echo__echo$/m);
    expect(await listDrafts(skills)).toEqual([]);
    expect(existsSync(drafted.path)).toBe(false);
  }, 30_000);

  it('says how to get a trace when the job ran without one', async () => {
    const jobId = await tracedJob({ trace: false });
    expect(await draftFromJob(deps(), jobId, catalog())).toEqual({ ok: false, reason: expect.stringContaining('ORCH_TRACE_TOOL_CALLS=true') });
  }, 30_000);

  it('reports a job that does not exist', async () => {
    services = await testServices();
    expect(await draftFromJob(deps(), 'job_missing', catalog())).toEqual({ ok: false, reason: 'no job job_missing.' });
  });

  it('does not write a second draft over the first, and never overwrites a served skill', async () => {
    const jobId = await tracedJob();
    const skills = catalog();
    const first = await draftFromJob(deps(), jobId, skills);
    expect(first.ok).toBe(true);
    expect(await draftFromJob(deps(), jobId, skills)).toEqual({ ok: false, reason: expect.stringMatching(/already exists; approve or reject it first/) });
    if (!first.ok) return;

    await approveDraft(skills, first.name);
    const again = await draftFromJob(deps(), jobId, skills);
    expect(again.ok).toBe(true);
    const servedBefore = readFileSync(join(skills, `${first.name}.md`), 'utf8');
    expect(await approveDraft(skills, first.name)).toEqual({ ok: false, reason: expect.stringMatching(/already exists in the catalog; it is not overwritten/) });
    expect(readFileSync(join(skills, `${first.name}.md`), 'utf8')).toBe(servedBefore);
    // The draft that could not be approved is still there for the person to decide on.
    expect((await listDrafts(skills)).map(draft => draft.name)).toEqual([first.name]);
  }, 30_000);

  it('rejecting deletes the draft and nothing else', async () => {
    const jobId = await tracedJob();
    const skills = catalog();
    const drafted = await draftFromJob(deps(), jobId, skills);
    if (!drafted.ok) throw new Error(drafted.reason);
    writeFileSync(join(skills, 'keep-me.md'), '---\nname: keep-me\ndescription: x\n---\nbody\n');
    expect(await rejectDraft(skills, drafted.name)).toEqual({ ok: true, path: drafted.path });
    expect(await listDrafts(skills)).toEqual([]);
    expect(existsSync(join(skills, 'keep-me.md'))).toBe(true);
    expect(await rejectDraft(skills, drafted.name)).toEqual({ ok: false, reason: `no draft named ${drafted.name}.` });
  }, 30_000);
});

describe('the review gate refuses a name that is not a draft name', () => {
  // A served skill sits exactly where `../evil` from the drafts directory points, and the same name has a draft's
  // shape in the catalog's parent. Without the name check, reject would delete the served skill.
  it.each(['../evil', '..\\evil', 'a/b', 'UPPER', '.hidden', '', 'x'.repeat(200)])('approve and reject refuse %j and touch nothing', async name => {
    const skills = catalog();
    const served = join(skills, 'evil.md');
    writeFileSync(served, '---\nname: evil\ndescription: a served skill\n---\nbody\n');
    const approved = await approveDraft(skills, name);
    const rejected = await rejectDraft(skills, name);
    expect(approved).toEqual({ ok: false, reason: expect.stringContaining('is not a skill name') });
    expect(rejected).toEqual({ ok: false, reason: expect.stringContaining('is not a skill name') });
    expect(readFileSync(served, 'utf8')).toContain('a served skill');
    expect(readdirSync(skills)).toEqual(['evil.md']);
  });

  it('lists nothing when there is no drafts directory yet', async () => {
    const skills = catalog();
    expect(await listDrafts(skills)).toEqual([]);
    expect(existsSync(draftsDir(skills))).toBe(false);
  });
});
