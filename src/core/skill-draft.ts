/**
 * Turning a traced job into a draft skill for skills-router: a Markdown file with a small frontmatter block.
 *
 * This is deliberately a first draft and nothing more. A trace holds which tools were called, in what order and with what
 * outcome, and nothing about the arguments, the results or why a step was taken (the trace never records them), so the
 * draft lists the steps and says plainly what it cannot know. A person reads it, fixes the description and adds how to read
 * each result, and only then approves it. Pure functions, no I/O.
 */

export interface TracedCall {
  tool: string;
  ok: boolean;
}

export interface DistillInput {
  jobId: string;
  /** The job's final state. Only a succeeded job is a procedure worth keeping. */
  state: string;
  instruction: string;
  calls: readonly TracedCall[];
}

export interface SkillDraft {
  /** Also the file name, so it stays within [a-z0-9-]. */
  name: string;
  description: string;
  keywords: string[];
  /** Tools a client must have from other MCP servers (`server__tool`); the orchestrator's own toolkit is not listed. */
  tools: string[];
  body: string;
  sourceJob: string;
}

export type Distilled = { ok: true; draft: SkillDraft } | { ok: false; reason: string };

/** Calls that say nothing about how a task was done. */
const BOOKKEEPING: ReadonlySet<string> = new Set(['finish', 'report_progress']);

const STOP_WORDS: ReadonlySet<string> = new Set(
  `a an and the to of for in on with at by from about is are was were be been it its this that these those
   i me my we our you your please can could would should do does did how what which who when why will
   some any all each one then than also just into over under not no`.split(/\s+/)
);

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const contentWords = (text: string): string[] =>
  (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(word => word.length > 2 && !STOP_WORDS.has(word));

/** Most frequent first, ties by first appearance, so the same task always gives the same keywords. */
function topKeywords(text: string, limit: number): string[] {
  const counts = new Map<string, number>();
  for (const word of contentWords(text)) counts.set(word, (counts.get(word) ?? 0) + 1);
  return [...counts.keys()]
    .map((word, index) => ({ word, index, count: counts.get(word) ?? 0 }))
    .sort((a, b) => b.count - a.count || a.index - b.index)
    .slice(0, limit)
    .map(entry => entry.word);
}

export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,80}$/;

function nameFor(jobId: string, instruction: string): string {
  const slug = contentWords(instruction).slice(0, 4).join('-');
  const suffix = jobId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-6);
  return `distilled-${slug === '' ? 'task' : slug}-${suffix}`.slice(0, 80).replace(/-+$/, '');
}

interface Step {
  tool: string;
  calls: number;
  failed: number;
}

/** Consecutive calls of one tool become one step, so a loop of twenty reads is a line, not twenty. */
function stepsOf(calls: readonly TracedCall[]): Step[] {
  const steps: Step[] = [];
  for (const call of calls) {
    const last = steps.at(-1);
    if (last !== undefined && last.tool === call.tool) {
      last.calls += 1;
      if (!call.ok) last.failed += 1;
    } else {
      steps.push({ tool: call.tool, calls: 1, failed: call.ok ? 0 : 1 });
    }
  }
  return steps;
}

const isClientTool = (tool: string): boolean => tool.includes('__');

const isMeaningful = (call: TracedCall): boolean => !BOOKKEEPING.has(call.tool) && call.tool !== 'unknown';

/**
 * The tools of a trace in the order they were used, bookkeeping and made-up names left out and consecutive calls of
 * one tool joined. It is what a draft's steps list, and what a replay is scored against.
 */
export function meaningfulSteps(calls: readonly TracedCall[]): string[] {
  return stepsOf(calls.filter(isMeaningful)).map(step => step.tool);
}

export function distillSkill(input: DistillInput): Distilled {
  if (input.state !== 'succeeded') {
    return { ok: false, reason: `only a job that succeeded can become a skill; this one is ${input.state}.` };
  }
  if (input.calls.length === 0) {
    return { ok: false, reason: 'no tool calls were traced for this job. Run the orchestrator with ORCH_TRACE_TOOL_CALLS=true and run the task again.' };
  }
  const meaningful = input.calls.filter(isMeaningful);
  if (meaningful.length === 0) {
    return { ok: false, reason: 'the trace holds only bookkeeping calls (finish, report_progress), so there is no procedure to keep.' };
  }
  if (meaningful.every(call => !call.ok)) {
    return { ok: false, reason: 'every tool call in the trace failed, so the trace shows no working procedure.' };
  }

  const steps = stepsOf(meaningful);
  const failed = meaningful.filter(call => !call.ok).length;
  const tools = [...new Set(meaningful.map(call => call.tool).filter(isClientTool))];
  const lines = steps.map((step, index) => {
    const kind = isClientTool(step.tool) ? 'a tool your other MCP servers provide' : "one of the orchestrator's own agent tools";
    const times = step.calls === 1 ? 'once' : `${step.calls} times${step.failed > 0 ? `, ${step.failed} failed` : ''}`;
    return `${index + 1}. \`${step.tool}\` (${kind}), called ${times}${step.calls === 1 && step.failed > 0 ? ' and failed' : ''}.`;
  });

  const body = [
    `Distilled from job ${input.jobId}, which succeeded after ${meaningful.length} tool calls (${failed} failed). This is a draft: a person must read it, correct the description and add how to read each result before it is served.`,
    '',
    'Task it solved:',
    '',
    `> ${oneLine(input.instruction, 400)}`,
    '',
    'Steps, in the order the agent took them:',
    '',
    ...lines,
    '',
    'Not captured: the arguments, the results and the reason for each step. The trace records only the tool, whether it failed and how long it took. Add what a model needs to repeat this without guessing.'
  ].join('\n');

  return {
    ok: true,
    draft: {
      name: nameFor(input.jobId, input.instruction),
      description: `Procedure from a job that succeeded: ${oneLine(input.instruction, 120)}`,
      keywords: topKeywords(input.instruction, 8),
      tools,
      body,
      sourceJob: input.jobId
    }
  };
}

/** Keys that only a draft carries. Approval removes them: the served file is a plain skill. */
export const DRAFT_ONLY_KEYS = ['status', 'source_job', 'verified', 'replay'] as const;

export function renderSkill(draft: SkillDraft, options: { asDraft: boolean }): string {
  const head = [
    '---',
    `name: ${draft.name}`,
    `description: ${draft.description.replace(/\s+/g, ' ')}`,
    `keywords: ${draft.keywords.join(', ')}`,
    `tools: ${draft.tools.join(', ')}`,
    ...(options.asDraft ? ['status: draft', `source_job: ${draft.sourceJob}`, 'verified: false'] : []),
    '---',
    ''
  ];
  return `${head.join('\n')}\n${draft.body}\n`;
}

export interface ParsedSkill {
  meta: Map<string, string>;
  body: string;
}

/** The same frontmatter reading as skills-router: a `---` block of `key: value` lines, then the body. */
export function parseSkillFile(text: string): ParsedSkill {
  const stripped = text.replace(/\r\n/g, '\n').trimStart();
  if (!stripped.startsWith('---')) throw new Error("missing '---' frontmatter block");
  const rest = stripped.slice(3).replace(/^\n+/, '');
  const end = rest.indexOf('\n---');
  if (end < 0) throw new Error('unterminated frontmatter block');
  const meta = new Map<string, string>();
  for (const raw of rest.slice(0, end).split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon < 0) throw new Error(`bad frontmatter line ${JSON.stringify(line.slice(0, 40))}`);
    meta.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { meta, body: rest.slice(end + 4).replace(/^\n+/, '') };
}

/** A draft with the result of a replay written into its frontmatter; the rest of the file is untouched. */
export function withVerification(text: string, verdict: string, replay: string): string {
  const { meta, body } = parseSkillFile(text);
  meta.set('verified', verdict);
  meta.set('replay', replay.replace(/\s+/g, ' '));
  const head = ['---', ...[...meta].map(([key, value]) => `${key}: ${value}`), '---', ''];
  return `${head.join('\n')}\n${body.trimEnd()}\n`;
}

/** A draft as a served skill: the same file without the draft-only keys. */
export function approvedText(text: string): string {
  const { meta, body } = parseSkillFile(text);
  for (const key of DRAFT_ONLY_KEYS) meta.delete(key);
  const head = ['---', ...[...meta].map(([key, value]) => `${key}: ${value}`), '---', ''];
  return `${head.join('\n')}\n${body.trimEnd()}\n`;
}
