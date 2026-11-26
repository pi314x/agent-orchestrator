import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { applyDeclarativeConfig, loadDeclarativeConfigFile } from './config-file.js';
import { loadConfig } from './config.js';
import { EventLog } from './core/events.js';
import { JobStore } from './core/jobs.js';
import { parseSkillFile } from './core/skill-draft.js';
import { ADHERENCE_PASS } from './core/skill-verify.js';
import { migrate } from './db/migrate.js';
import { assertSearchSupport, openDatabase } from './db/open.js';
import { createLogger } from './logger.js';
import { createServices } from './services.js';
import { approveDraft, draftFromJob, draftsDir, listDrafts, rejectDraft, verifyDraft } from './skills-drafts.js';
import { makeJobJudge } from './skills-judge.js';

const USAGE = `pnpm skills draft <jobId>     turn a succeeded, traced job into a draft skill
pnpm skills list              list the drafts waiting for review, with their replay verdict
pnpm skills verify <name>     replay the draft's task with and without the draft and score what a model does with it
pnpm skills approve <name>    serve a draft: move it into the catalog (after you have read and edited it)
pnpm skills reject <name>     delete a draft

--dir <directory>   the skills catalog (default: $SKILLS_DIR, the variable skills-router reads). Drafts live in <directory>/.drafts,
                    which skills-router never serves.
--runs <n>          verify: jobs per arm, with the draft and without it (1 to 5, default 1)
--timeout <sec>     verify: how long to wait for the jobs (default 300)
--yes               verify: go ahead. A replay runs real jobs: it spends the runner's tokens and repeats whatever the
                    task's tools do, writes included.
--judge             verify: when the checks pass, have a model read each pair of answers (twice, order swapped) and downgrade the
                    pass to a fail if it prefers the answers without the draft. It adds up to 2 judge jobs per pair, only
                    when the checks pass, and can never turn a fail into a pass.
--force             approve: serve a draft whose replay failed

A job is only traceable if the orchestrator ran with ORCH_TRACE_TOOL_CALLS=true.
verify exits 0 on a pass, 1 on a fail or an error, 3 when the replay is inconclusive.`;

const EXIT_INCONCLUSIVE = 3;

function integer(raw: string | undefined, fallback: number, min: number, max: number, flag: string): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${flag} must be a whole number from ${min} to ${max}.`);
  return value;
}

async function verifyCommand(skillsDir: string, name: string, options: { runs: number; timeoutSec: number; yes: boolean; judge: boolean }): Promise<number> {
  if (!options.yes) {
    let tools = '(none recorded)';
    try {
      tools = parseSkillFile(await readFile(join(draftsDir(skillsDir), `${name}.md`), 'utf8')).meta.get('tools') || tools;
    } catch {
      // A missing or unreadable draft is reported by the replay itself.
    }
    console.error(
      `verify replays the task ${name} came from ${options.runs * 2} times (${options.runs} without the draft, ${options.runs} with it), as the same agent with the same tool grants.\n` +
        `It spends the runner's tokens and repeats whatever the task's tools do, writes included. Tools in this draft: ${tools}.\n` +
        `${options.judge ? `With --judge, a pass is followed by up to ${options.runs * 2} judge jobs (each pair read twice, order swapped) on the same runner.\n` : ''}` +
        'Run it again with --yes to go ahead.'
    );
    return 2;
  }

  const config = { ...loadConfig(), traceToolCalls: true };
  const logger = createLogger(config);
  const db = openDatabase({ url: config.dbUrl });
  try {
    await assertSearchSupport(db);
    await migrate(db);
    const services = createServices({ config, db, logger });
    // The task's tool grants resolve through the registered tool servers, which the declarative config provides at boot.
    const declarative = await loadDeclarativeConfigFile(config.configFile);
    if (declarative.path !== undefined) await applyDeclarativeConfig(services, declarative.config);
    services.scheduler.start();
    try {
      const result = await verifyDraft(
        { jobs: services.jobs, events: services.events, scheduler: services.scheduler },
        skillsDir,
        name,
        {
          runs: options.runs,
          timeoutMs: options.timeoutSec * 1000,
          ...(options.judge && { judge: makeJobJudge({ agents: services.agents, scheduler: services.scheduler, jobs: services.jobs }, { timeoutMs: options.timeoutSec * 1000 }) })
        }
      );
      if (!result.ok) {
        console.error(result.reason);
        return 1;
      }
      const { verification } = result;
      console.log(`Verdict: ${verification.verdict}\n${verification.reasons.map(reason => `- ${reason}`).join('\n')}`);
      console.log(`\nWritten to the draft: verified: ${verification.verdict}. (Adherence passes at ${Math.round(ADHERENCE_PASS * 100)}%; the replay judges whether the draft can be followed, not whether its output is good.)`);
      return verification.verdict === 'pass' ? 0 : verification.verdict === 'fail' ? 1 : EXIT_INCONCLUSIVE;
    } finally {
      await services.scheduler.shutdown();
      await services.proxy.close();
    }
  } finally {
    await db.close();
  }
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      runs: { type: 'string' },
      timeout: { type: 'string' },
      yes: { type: 'boolean' },
      judge: { type: 'boolean' },
      force: { type: 'boolean' },
      help: { type: 'boolean' }
    },
    allowPositionals: true
  });
  const [command, target] = positionals;
  const skillsDir = values.dir ?? process.env['SKILLS_DIR'];
  if (values.help === true || command === undefined) {
    console.log(USAGE);
    return command === undefined && values.help !== true ? 2 : 0;
  }
  if (skillsDir === undefined || skillsDir === '') {
    console.error('Name the skills catalog with --dir or SKILLS_DIR.');
    return 2;
  }
  if (!['draft', 'list', 'verify', 'approve', 'reject'].includes(command)) {
    console.error(`Unknown command "${command}".\n\n${USAGE}`);
    return 2;
  }
  if (command !== 'list' && (target === undefined || target === '')) {
    console.error(`${command} needs ${command === 'draft' ? 'a job id' : 'a draft name'}.`);
    return 2;
  }

  if (command === 'list') {
    const drafts = await listDrafts(skillsDir);
    if (drafts.length === 0) console.log(`No drafts in ${draftsDir(skillsDir)}.`);
    for (const draft of drafts) {
      console.log(`${draft.name}  (job ${draft.sourceJob}, verified: ${draft.verified})\n  ${draft.description}${draft.replay === '' ? '' : `\n  replay: ${draft.replay}`}`);
    }
    return 0;
  }

  if (command === 'verify') {
    return verifyCommand(skillsDir, target as string, {
      runs: integer(values.runs, 1, 1, 5, '--runs'),
      timeoutSec: integer(values.timeout, 300, 10, 3600, '--timeout'),
      yes: values.yes === true,
      judge: values.judge === true
    });
  }

  if (command === 'approve' || command === 'reject') {
    const result = command === 'approve' ? await approveDraft(skillsDir, target as string, { force: values.force === true }) : await rejectDraft(skillsDir, target as string);
    if (!result.ok) {
      console.error(result.reason);
      return 1;
    }
    console.log(command === 'approve' ? `Approved: ${result.path}` : `Deleted: ${result.path}`);
    if (command === 'approve' && 'verified' in result && result.verified !== 'pass') {
      console.warn(`Note: this draft is served without a passing replay (verified: ${result.verified}).`);
    }
    return 0;
  }

  const db = openDatabase({ url: loadConfig().dbUrl });
  try {
    const result = await draftFromJob({ jobs: new JobStore(db), events: new EventLog(db) }, target as string, skillsDir);
    if (!result.ok) {
      console.error(result.reason);
      return 1;
    }
    console.log(`Draft written: ${result.path}\nRead it, fix the description and add how to read each result, then: pnpm skills verify ${result.name} --yes (optional), pnpm skills approve ${result.name}`);
    if (result.truncated) console.warn('The trace was cut off at its limit, so the draft may be missing the end of the run.');
    return 0;
  } finally {
    await db.close();
  }
}

process.exitCode = await main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  return 2;
});
