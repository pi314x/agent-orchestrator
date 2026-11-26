import { describe, expect, it } from 'vitest';
import { SKILL_NAME, approvedText, distillSkill, parseSkillFile, renderSkill, type DistillInput, type SkillDraft } from '../../src/core/skill-draft.js';

const input = (overrides: Partial<DistillInput> = {}): DistillInput => ({
  jobId: 'job_01HZZABCDEF',
  state: 'succeeded',
  instruction: 'Review the pull request for security problems and summarize the findings',
  calls: [
    { tool: 'github__get_pull_request', ok: true },
    { tool: 'github__get_diff', ok: true },
    { tool: 'github__get_diff', ok: false },
    { tool: 'memory_write', ok: true },
    { tool: 'report_progress', ok: true },
    { tool: 'finish', ok: true }
  ],
  ...overrides
});

const draftOf = (overrides: Partial<DistillInput> = {}): SkillDraft => {
  const result = distillSkill(input(overrides));
  if (!result.ok) throw new Error(result.reason);
  return result.draft;
};

describe('distillSkill refuses what is not a procedure', () => {
  it('a job that did not succeed', () => {
    expect(distillSkill(input({ state: 'failed' }))).toEqual({ ok: false, reason: expect.stringMatching(/only a job that succeeded.*failed/) });
  });

  it('a job with no traced calls, and says how to get a trace', () => {
    expect(distillSkill(input({ calls: [] }))).toEqual({ ok: false, reason: expect.stringContaining('ORCH_TRACE_TOOL_CALLS=true') });
  });

  it('a trace of bookkeeping calls and made-up tool names only', () => {
    const calls = [{ tool: 'report_progress', ok: true }, { tool: 'unknown', ok: false }, { tool: 'finish', ok: true }];
    expect(distillSkill(input({ calls }))).toEqual({ ok: false, reason: expect.stringMatching(/only bookkeeping calls/) });
  });

  it('a trace in which every real call failed', () => {
    const calls = [{ tool: 'github__get_diff', ok: false }, { tool: 'finish', ok: true }];
    expect(distillSkill(input({ calls }))).toEqual({ ok: false, reason: expect.stringMatching(/every tool call .* failed/) });
  });
});

describe('the draft', () => {
  it('lists only tools a client must have from other servers, in the order they were first used', () => {
    expect(draftOf().tools).toEqual(['github__get_pull_request', 'github__get_diff']);
  });

  it('joins consecutive calls of one tool into a step and counts the failures', () => {
    const { body } = draftOf();
    expect(body).toContain('1. `github__get_pull_request` (a tool your other MCP servers provide), called once.');
    expect(body).toContain('2. `github__get_diff` (a tool your other MCP servers provide), called 2 times, 1 failed.');
    expect(body).toContain("3. `memory_write` (one of the orchestrator's own agent tools), called once.");
  });

  it('leaves bookkeeping calls out of the steps', () => {
    expect(draftOf().body).not.toMatch(/`finish`|`report_progress`/);
  });

  it('says what a trace cannot know, and that a person must review it', () => {
    const { body } = draftOf();
    expect(body).toMatch(/This is a draft: a person must read it/);
    expect(body).toMatch(/Not captured: the arguments, the results and the reason for each step/);
  });

  it('takes keywords from the task, most frequent first and then in order, without stop words', () => {
    expect(draftOf({ instruction: 'Review the pull request, then review the diff for security problems' }).keywords).toEqual([
      'review',
      'pull',
      'request',
      'diff',
      'security',
      'problems'
    ]);
  });

  it('is the same every time for the same job', () => {
    expect(draftOf()).toEqual(draftOf());
  });

  it('cuts a long instruction in the body and in the description', () => {
    const draft = draftOf({ instruction: `${'word '.repeat(300)}end` });
    expect(draft.description.length).toBeLessThan(160);
    expect(draft.body.split('\n').find(line => line.startsWith('> '))!.length).toBeLessThanOrEqual(402);
  });

  it.each(['Résumé der Änderungen schreiben', '日本語のタスク', '   ', '../../etc/passwd; rm -rf /', 'A'.repeat(500)])(
    'always has a name safe to use as a file name (%s)',
    instruction => {
      expect(draftOf({ instruction }).name).toMatch(SKILL_NAME);
    }
  );

  it('ends the name in the last six characters of the job id, so two jobs of one task do not collide', () => {
    expect(draftOf({ jobId: 'job_01HZZABCDEF' }).name).toMatch(/^distilled-review-pull-request-security-abcdef$/);
    expect(draftOf({ jobId: 'job_01HZZXYZ123' }).name).not.toBe(draftOf({ jobId: 'job_01HZZABCDEF' }).name);
  });
});

describe('rendering and approval', () => {
  it('writes a draft with its draft-only keys, in the frontmatter format skills-router reads', () => {
    const text = renderSkill(draftOf(), { asDraft: true });
    const { meta, body } = parseSkillFile(text);
    expect(meta.get('status')).toBe('draft');
    expect(meta.get('verified')).toBe('false');
    expect(meta.get('source_job')).toBe('job_01HZZABCDEF');
    expect(meta.get('tools')).toBe('github__get_pull_request, github__get_diff');
    expect(body).toContain('Steps, in the order the agent took them:');
  });

  it('approval removes the draft-only keys and keeps the rest unchanged', () => {
    const draft = draftOf();
    const text = approvedText(renderSkill(draft, { asDraft: true }));
    const { meta, body } = parseSkillFile(text);
    expect([...meta.keys()]).toEqual(['name', 'description', 'keywords', 'tools']);
    expect(meta.get('name')).toBe(draft.name);
    expect(text).not.toMatch(/status:|source_job:|verified:/);
    expect(body.trim()).toBe(draft.body.trim());
  });

  it('a served skill equals a rendered one without the draft keys', () => {
    const draft = draftOf();
    expect(approvedText(renderSkill(draft, { asDraft: true }))).toBe(renderSkill(draft, { asDraft: false }));
  });

  it('rejects a file with no frontmatter instead of guessing', () => {
    expect(() => parseSkillFile('just text')).toThrow(/frontmatter/);
    expect(() => parseSkillFile('---\nname: x\nno end')).toThrow(/unterminated/);
  });
});
