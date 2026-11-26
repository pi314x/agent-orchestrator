import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { toSnapshot } from '../../src/core/registry.js';
import type { Services } from '../../src/services.js';
import { approveDraft, draftFromJob, draftsDir, listDrafts, verifyDraft } from '../../src/skills-drafts.js';
import { closeServices, testServices } from '../helpers.js';

const FIXTURE = fileURLToPath(new URL('../fixtures/echo-mcp-server.ts', import.meta.url));
const TSX = fileURLToPath(new URL('../../node_modules/.bin/tsx', import.meta.url));

type Mode = 'follow' | 'ignore' | 'skilled-fails' | 'all-fail';
const WITH_DRAFT = 'A procedure that worked on a similar task is below.';
const TASK = 'Echo the greeting and add two numbers';

let services: Services | undefined;
const dirs: string[] = [];
afterEach(async () => {
  if (services !== undefined) await closeServices(services);
  services = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface World {
  jobId: string;
  agentId: string;
  skills: string;
  name: string;
  setMode(mode: Mode): void;
  seen: { instruction: string; agentId: string }[];
}

const deps = () => ({ jobs: services!.jobs, events: services!.events, scheduler: services!.scheduler });

/** A real traced job (echo, add, finish), a draft made from it, and a mock "model" whose behaviour in a replay the test sets. */
async function world(): Promise<World> {
  let mode: Mode | 'source' = 'source';
  const seen: World['seen'] = [];
  services = await testServices({
    config: { traceToolCalls: true },
    retry: { maxRetries: 0 },
    mockScript: job => {
      const withDraft = job.instruction.includes(WITH_DRAFT);
      if (mode !== 'source') seen.push({ instruction: job.instruction, agentId: job.agentId });
      // The answer differs by arm, so a judge has something to tell apart.
      const answer = withDraft ? 'skilled answer' : 'baseline answer';
      const fullRun = { toolCalls: [{ name: 'echo__echo', input: { text: 'hi' } }, { name: 'echo__add', input: { a: 1, b: 2 } }, { name: 'finish', input: { text: answer } }] };
      const shortRun = { toolCalls: [{ name: 'echo__echo', input: { text: 'hi' } }, { name: 'finish', input: { text: answer } }] };
      const failure = { fail: { code: 'RUNNER_FAILED' as const, message: 'the model gave up' } };
      if (mode === 'source') return fullRun;
      if (mode === 'all-fail') return failure;
      if (mode === 'skilled-fails') return withDraft ? failure : shortRun;
      if (mode === 'ignore') return shortRun;
      return withDraft ? fullRun : shortRun;
    }
  });
  await services.proxy.register({ name: 'echo', transport: { type: 'stdio', command: TSX, args: [FIXTURE] } });
  const agent = await services.agents.create({ name: 'replayer', instructions: 'Work.', runner: 'mock', toolGrants: ['echo/echo', 'echo/add'] });
  const job = await services.scheduler.submit({ backend: 'local', agentId: agent.id, agentSnapshot: toSnapshot(agent), instruction: TASK });
  await services.scheduler.drain();

  const skills = mkdtempSync(join(tmpdir(), 'skills-verify-'));
  dirs.push(skills);
  const drafted = await draftFromJob(deps(), job.id, skills);
  if (!drafted.ok) throw new Error(drafted.reason);
  return { jobId: job.id, agentId: agent.id, skills, name: drafted.name, setMode: next => void (mode = next), seen };
}

const options = { runs: 1, timeoutMs: 20_000 };

describe('replaying a draft', () => {
  it('passes a draft that a model follows, writes the verdict into it, and approval serves it without the replay keys', async () => {
    const w = await world();
    w.setMode('follow');
    const result = await verifyDraft(deps(), w.skills, w.name, options);
    if (!result.ok) throw new Error(result.reason);

    expect(result.verification.verdict).toBe('pass');
    expect(result.verification.withSkill).toMatchObject({ runs: 1, succeeded: 1, adherence: 1, calls: 2 });
    expect(result.verification.baseline).toMatchObject({ runs: 1, succeeded: 1, adherence: 0.5, calls: 1 });

    const text = readFileSync(join(draftsDir(w.skills), `${w.name}.md`), 'utf8');
    expect(text).toMatch(/^verified: pass$/m);
    expect(text).toMatch(/^replay: 1 run\(s\) per arm; with draft: 1\/1 succeeded, adherence 100%, calls 2; without: 1\/1 succeeded, calls 1; tokens 0 vs 0$/m);
    expect(text.match(/^verified:/gm)).toHaveLength(1);
    expect(await listDrafts(w.skills)).toEqual([expect.objectContaining({ name: w.name, verified: 'pass', replay: expect.stringContaining('adherence 100%') })]);

    const approved = await approveDraft(w.skills, w.name);
    expect(approved).toMatchObject({ ok: true, verified: 'pass' });
    const served = readFileSync(join(w.skills, `${w.name}.md`), 'utf8');
    expect(served).not.toMatch(/status:|source_job:|verified:|replay:/);
  }, 40_000);

  it('runs the task as the same agent: once as it was given and once with the draft added to the instruction', async () => {
    const w = await world();
    w.setMode('follow');
    await verifyDraft(deps(), w.skills, w.name, options);
    expect(w.seen).toHaveLength(2);
    expect(w.seen.every(entry => entry.agentId === w.agentId)).toBe(true);
    const plain = w.seen.find(entry => !entry.instruction.includes(WITH_DRAFT));
    const skilled = w.seen.find(entry => entry.instruction.includes(WITH_DRAFT));
    expect(plain?.instruction).toBe(TASK);
    expect(skilled?.instruction.startsWith(TASK)).toBe(true);
    expect(skilled?.instruction).toContain('Steps, in the order the agent took them');
  }, 40_000);

  it('uses runs jobs per arm', async () => {
    const w = await world();
    w.setMode('follow');
    const result = await verifyDraft(deps(), w.skills, w.name, { ...options, runs: 2 });
    expect(w.seen).toHaveLength(4);
    expect(result.ok && result.verification.withSkill.runs).toBe(2);
  }, 40_000);

  it('fails a draft that a model succeeds with but does not follow, and the review gate then refuses it unless forced', async () => {
    const w = await world();
    w.setMode('ignore');
    const result = await verifyDraft(deps(), w.skills, w.name, options);
    expect(result.ok && result.verification.verdict).toBe('fail');
    expect(result.ok && result.verification.withSkill.adherence).toBe(0.5);

    const refused = await approveDraft(w.skills, w.name);
    expect(refused).toEqual({ ok: false, reason: expect.stringMatching(/replay of .* failed .*--force/) });
    expect((await listDrafts(w.skills)).map(draft => draft.name)).toEqual([w.name]);

    const forced = await approveDraft(w.skills, w.name, { force: true });
    expect(forced).toMatchObject({ ok: true, verified: 'fail' });
  }, 40_000);

  it('fails a draft that breaks a task that works without it', async () => {
    const w = await world();
    w.setMode('skilled-fails');
    const result = await verifyDraft(deps(), w.skills, w.name, options);
    expect(result.ok && result.verification.verdict).toBe('fail');
    expect(result.ok && result.verification.reasons.join(' ')).toMatch(/made the task worse/);
  }, 40_000);

  it('says there is nothing to score when no replay traced a tool call, and writes nothing', async () => {
    const w = await world();
    const before = readFileSync(join(draftsDir(w.skills), `${w.name}.md`), 'utf8');
    w.setMode('all-fail');
    expect(await verifyDraft(deps(), w.skills, w.name, options)).toEqual({ ok: false, reason: expect.stringMatching(/no tool calls were traced in any replay/) });
    expect(readFileSync(join(draftsDir(w.skills), `${w.name}.md`), 'utf8')).toBe(before);
  }, 40_000);

  it('lets an unverified or inconclusive draft through approval and says which it was', async () => {
    const w = await world();
    expect(await approveDraft(w.skills, w.name)).toMatchObject({ ok: true, verified: 'false' });
  }, 40_000);
});

type Ask = { task: string; first: string; second: string };
/** A judge that prefers the answer containing `winner`, wherever it is shown, and counts how often it was asked. */
const prefers = (winner: 'skilled' | 'baseline') => {
  const asked: Ask[] = [];
  const judge = async (input: Ask): Promise<'first' | 'second'> => {
    asked.push(input);
    return input.first.includes(winner) ? 'first' : 'second';
  };
  return { judge, asked };
};

describe('replaying with a judge', () => {
  it('keeps a pass when the judge prefers the answers with the draft, and records what it saw', async () => {
    const w = await world();
    w.setMode('follow');
    const { judge, asked } = prefers('skilled');
    const result = await verifyDraft(deps(), w.skills, w.name, { ...options, judge });
    if (!result.ok) throw new Error(result.reason);
    expect(result.verification.verdict).toBe('pass');
    expect(result.verification.judged).toEqual({ pairs: 1, skilled: 1, baseline: 0, tie: 0, skipped: 0 });
    // One pair, read twice with the order swapped, as the task it was given and with nothing else added.
    expect(asked).toHaveLength(2);
    expect(asked.every((entry) => entry.task === TASK)).toBe(true);
    expect(new Set(asked.map((entry) => entry.first))).toEqual(new Set(['skilled answer', 'baseline answer']));
    const text = readFileSync(join(draftsDir(w.skills), `${w.name}.md`), 'utf8');
    expect(text).toMatch(/^verified: pass$/m);
    expect(text).toMatch(/^replay: .*; judge: draft preferred 1, without 0, equal 0 of 1 pair\(s\)$/m);
  }, 40_000);

  it('turns a pass into a fail when the judge prefers the answers without the draft, and the gate then refuses it', async () => {
    const w = await world();
    w.setMode('follow');
    const result = await verifyDraft(deps(), w.skills, w.name, { ...options, judge: prefers('baseline').judge });
    expect(result.ok && result.verification.verdict).toBe('fail');
    expect(result.ok && result.verification.reasons.join(' ')).toMatch(/still made the result worse/);
    expect(readFileSync(join(draftsDir(w.skills), `${w.name}.md`), 'utf8')).toMatch(/^verified: fail$/m);
    expect(await approveDraft(w.skills, w.name)).toEqual({ ok: false, reason: expect.stringMatching(/replay of .* failed/) });
  }, 40_000);

  it('reads every pair, in both orders: two runs per arm are four judge calls', async () => {
    const w = await world();
    w.setMode('follow');
    const { judge, asked } = prefers('skilled');
    const result = await verifyDraft(deps(), w.skills, w.name, { ...options, runs: 2, judge });
    expect(result.ok && result.verification.judged?.pairs).toBe(2);
    expect(asked).toHaveLength(4);
  }, 40_000);

  it('does not ask the judge when the checks already fail: a judge can only downgrade a pass', async () => {
    const w = await world();
    w.setMode('ignore');
    const { judge, asked } = prefers('skilled');
    const result = await verifyDraft(deps(), w.skills, w.name, { ...options, judge });
    expect(result.ok && result.verification.verdict).toBe('fail');
    expect(result.ok && result.verification.judged).toBeUndefined();
    expect(result.ok && result.verification.reasons.join(' ')).toMatch(/The judge was not asked/);
    expect(asked).toEqual([]);
  }, 40_000);

  it('keeps the checks verdict and says so when the judge fails', async () => {
    const w = await world();
    w.setMode('follow');
    const result = await verifyDraft(deps(), w.skills, w.name, {
      ...options,
      judge: async () => {
        throw new Error('the judge job failed.');
      }
    });
    expect(result.ok && result.verification.verdict).toBe('pass');
    expect(result.ok && result.verification.judged).toBeUndefined();
    expect(result.ok && result.verification.reasons.join(' ')).toMatch(/The judge failed \(the judge job failed\.\), so the verdict comes from the checks alone/);
    expect(readFileSync(join(draftsDir(w.skills), `${w.name}.md`), 'utf8')).toMatch(/^verified: pass$/m);
  }, 40_000);

  it('never gives the judge a draft or the source job to read, only the task and the two answers', async () => {
    const w = await world();
    w.setMode('follow');
    const { judge, asked } = prefers('skilled');
    await verifyDraft(deps(), w.skills, w.name, { ...options, judge });
    for (const entry of asked) {
      expect(JSON.stringify(entry)).not.toContain('Steps, in the order the agent took them');
      expect(Object.keys(entry).sort()).toEqual(['first', 'second', 'task']);
    }
  }, 40_000);
});

describe('what it refuses to replay', () => {
  it('a draft whose source job is gone', async () => {
    services = await testServices({ config: { traceToolCalls: true } });
    const skills = mkdtempSync(join(tmpdir(), 'skills-verify-'));
    dirs.push(skills);
    mkdirSync(draftsDir(skills), { recursive: true });
    writeFileSync(join(draftsDir(skills), 'orphan.md'), '---\nname: orphan\ndescription: d\nkeywords: a\ntools: echo__echo\nstatus: draft\nsource_job: job_gone\nverified: false\n---\n\nBody.\n');
    expect(await verifyDraft(deps(), skills, 'orphan', options)).toEqual({ ok: false, reason: expect.stringContaining('job_gone') });
  });

  it('a draft that does not exist, and a name that is not a draft name', async () => {
    services = await testServices();
    const skills = mkdtempSync(join(tmpdir(), 'skills-verify-'));
    dirs.push(skills);
    expect(await verifyDraft(deps(), skills, 'nothing-here', options)).toEqual({ ok: false, reason: 'no draft named nothing-here.' });
    expect(await verifyDraft(deps(), skills, '../evil', options)).toEqual({ ok: false, reason: expect.stringContaining('is not a skill name') });
  });
});
