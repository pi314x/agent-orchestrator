import { describe, expect, it } from 'vitest';
import { approvedText, parseSkillFile, withVerification, type TracedCall } from '../../src/core/skill-draft.js';
import { ADHERENCE_PASS, adherenceOf, lcsLength, replayLine, summarizeArm, verify, type ReplayRun } from '../../src/core/skill-verify.js';

const calls = (...tools: string[]): TracedCall[] => tools.map(tool => ({ tool, ok: true }));
const run = (state: string, tools: string[], tokens?: number): ReplayRun => ({ state, calls: calls(...tools), ...(tokens !== undefined && { tokens }) });

const STEPS = ['github__get_pull_request', 'github__get_diff', 'github__post_review'];

describe('adherence', () => {
  it('counts the steps that appear in order', () => {
    expect(lcsLength(STEPS, ['github__get_pull_request', 'github__get_diff', 'github__post_review'])).toBe(3);
    expect(lcsLength(STEPS, ['github__post_review', 'github__get_diff', 'github__get_pull_request'])).toBe(1);
    expect(lcsLength(STEPS, [])).toBe(0);
  });

  it('is lenient about a skipped step and about extra calls, and strict about order', () => {
    const skipped = run('succeeded', ['github__get_pull_request', 'github__post_review']);
    const extra = run('succeeded', ['github__get_pull_request', 'memory_write', 'github__get_diff', 'memory_read', 'github__post_review']);
    const reversed = run('succeeded', ['github__post_review', 'github__get_diff', 'github__get_pull_request']);
    expect(adherenceOf(STEPS, skipped)).toBeCloseTo(2 / 3);
    expect(adherenceOf(STEPS, extra)).toBe(1 - 0 / 3);
    expect(adherenceOf(STEPS, reversed)).toBeCloseTo(1 / 3);
  });

  it('ignores bookkeeping calls and made-up names, as the draft did', () => {
    const noisy = run('succeeded', ['report_progress', 'github__get_pull_request', 'unknown', 'github__get_diff', 'github__post_review', 'finish']);
    expect(adherenceOf(STEPS, noisy)).toBe(1);
  });

  it('counts a repeated call of one tool as one step, like the draft', () => {
    expect(adherenceOf(['a__x', 'a__y'], run('succeeded', ['a__x', 'a__x', 'a__x', 'a__y']))).toBe(1);
  });

  it('refuses to score against a draft with no steps instead of calling it perfect', () => {
    expect(() => adherenceOf([], run('succeeded', ['a__x']))).toThrow(/no steps/);
  });
});

describe('summarizeArm', () => {
  it('averages adherence, calls and tokens, and leaves tokens out when no run reported any', () => {
    const summary = summarizeArm(['a__x', 'a__y'], [run('succeeded', ['a__x', 'a__y', 'finish'], 100), run('failed', ['a__x'], 300)]);
    expect(summary).toEqual({ runs: 2, succeeded: 1, adherence: 0.75, calls: 1.5, tokens: 200 });
    expect(summarizeArm(['a__x'], [run('succeeded', ['a__x'])])).not.toHaveProperty('tokens');
  });

  it('needs at least one run', () => {
    expect(() => summarizeArm(['a__x'], [])).toThrow(/at least one run/);
  });
});

describe('verify', () => {
  const follows = run('succeeded', STEPS);
  const ignores = run('succeeded', ['github__get_pull_request']);
  const ok = run('succeeded', ['github__get_pull_request', 'github__get_diff']);

  it('passes when every run with the draft succeeds and reproduces enough of it', () => {
    const result = verify(STEPS, [ok], [follows]);
    expect(result.verdict).toBe('pass');
    expect(result.reasons[0]).toMatch(/reproduced 100% of its steps in order/);
  });

  it(`fails when the runs succeed but the draft was not followed (below ${ADHERENCE_PASS * 100}%)`, () => {
    const result = verify(STEPS, [ok], [ignores]);
    expect(result.verdict).toBe('fail');
    expect(result.reasons[0]).toMatch(/did not follow it/);
  });

  it('is a pass at exactly the threshold', () => {
    const steps = ['a__1', 'a__2', 'a__3', 'a__4', 'a__5'];
    expect(verify(steps, [run('succeeded', steps)], [run('succeeded', ['a__1', 'a__2', 'a__3', 'a__4'])]).verdict).toBe('pass');
    expect(verify(steps, [run('succeeded', steps)], [run('succeeded', ['a__1', 'a__2', 'a__3'])]).verdict).toBe('fail');
  });

  it('fails when the draft made a task that works without it fail', () => {
    const result = verify(STEPS, [ok], [run('failed', STEPS)]);
    expect(result.verdict).toBe('fail');
    expect(result.reasons.join(' ')).toMatch(/made the task worse/);
  });

  it('is inconclusive when the task fails without the draft too: the replay cannot tell the draft from the task', () => {
    const result = verify(STEPS, [run('failed', [])], [run('failed', STEPS)]);
    expect(result.verdict).toBe('inconclusive');
    expect(result.reasons.join(' ')).toMatch(/task is unreliable/);
  });

  it('does not let efficiency decide: a draft that costs more calls and tokens still passes, and says so', () => {
    const cheap = run('succeeded', ['github__get_pull_request'], 100);
    const dear = run('succeeded', STEPS, 900);
    const result = verify(STEPS, [cheap], [dear]);
    expect(result.verdict).toBe('pass');
    expect(result.reasons.join('\n')).toMatch(/Calls per run: 3 with the draft, 1 without\. Reported only; it decides nothing\./);
    expect(result.reasons.join('\n')).toMatch(/Tokens per run: 900 with the draft, 100 without\./);
  });

  it('warns that fewer than three runs per arm is weak evidence', () => {
    expect(verify(STEPS, [ok], [follows]).reasons.join(' ')).toMatch(/Only 1 run per arm/);
    const three = [follows, follows, follows];
    expect(verify(STEPS, three, three).reasons.join(' ')).not.toMatch(/weak evidence/);
  });

  it('averages adherence across runs, so one deviant run in four does not sink a draft but two in three do', () => {
    const forgiven = verify(STEPS, [ok], [follows, follows, follows, ignores]);
    expect(forgiven.withSkill.adherence).toBeCloseTo((3 + 1 / 3) / 4);
    expect(forgiven.verdict).toBe('pass');
    const sunk = verify(STEPS, [ok], [follows, follows, ignores]);
    expect(sunk.withSkill.adherence).toBeCloseTo((2 + 1 / 3) / 3);
    expect(sunk.verdict).toBe('fail');
  });

  it('writes a one-line summary with both arms', () => {
    const line = replayLine(verify(STEPS, [ok], [follows]));
    expect(line).toBe('1 run(s) per arm; with draft: 1/1 succeeded, adherence 100%, calls 3; without: 1/1 succeeded, calls 2');
    expect(line).not.toContain('\n');
  });
});

describe('a verdict in the draft file', () => {
  const DRAFT = '---\nname: x\ndescription: d\nkeywords: a\ntools: a__x\nstatus: draft\nsource_job: job_1\nverified: false\n---\n\nBody line.\n';

  it('replaces verified, adds the replay line and leaves everything else alone', () => {
    const { meta, body } = parseSkillFile(withVerification(DRAFT, 'pass', '1 run(s)\nper arm'));
    expect(meta.get('verified')).toBe('pass');
    expect(meta.get('replay')).toBe('1 run(s) per arm');
    expect([...meta.keys()]).toEqual(['name', 'description', 'keywords', 'tools', 'status', 'source_job', 'verified', 'replay']);
    expect(body.trim()).toBe('Body line.');
  });

  it('is removed again on approval, with every other draft-only key', () => {
    const served = approvedText(withVerification(DRAFT, 'pass', 'numbers'));
    expect(served).not.toMatch(/status:|source_job:|verified:|replay:/);
    expect([...parseSkillFile(served).meta.keys()]).toEqual(['name', 'description', 'keywords', 'tools']);
  });

  it('can be rewritten by a second replay without duplicating a key', () => {
    const twice = withVerification(withVerification(DRAFT, 'fail', 'first'), 'pass', 'second');
    expect(twice.match(/^verified:/gm)).toHaveLength(1);
    expect(twice.match(/^replay:/gm)).toHaveLength(1);
    expect(parseSkillFile(twice).meta.get('verified')).toBe('pass');
  });
});
