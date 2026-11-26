import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { EventLog } from './core/events.js';
import { JobStore } from './core/jobs.js';
import { openDatabase } from './db/open.js';
import { approveDraft, draftFromJob, draftsDir, listDrafts, rejectDraft } from './skills-drafts.js';

const USAGE = `pnpm skills draft <jobId>     turn a succeeded, traced job into a draft skill
pnpm skills list              list the drafts waiting for review
pnpm skills approve <name>    serve a draft: move it into the catalog (after you have read and edited it)
pnpm skills reject <name>     delete a draft

--dir <directory>   the skills catalog (default: $SKILLS_DIR, the variable skills-router reads). Drafts live in <directory>/.drafts,
                    which skills-router never serves.

A job is only traceable if the orchestrator ran with ORCH_TRACE_TOOL_CALLS=true.`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, options: { dir: { type: 'string' }, help: { type: 'boolean' } }, allowPositionals: true });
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
  if (!['draft', 'list', 'approve', 'reject'].includes(command)) {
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
    for (const draft of drafts) console.log(`${draft.name}  (job ${draft.sourceJob})\n  ${draft.description}`);
    return 0;
  }

  if (command === 'approve' || command === 'reject') {
    const result = command === 'approve' ? await approveDraft(skillsDir, target as string) : await rejectDraft(skillsDir, target as string);
    if (!result.ok) {
      console.error(result.reason);
      return 1;
    }
    console.log(command === 'approve' ? `Approved: ${result.path}` : `Deleted: ${result.path}`);
    return 0;
  }

  const db = openDatabase({ url: loadConfig().dbUrl });
  try {
    const result = await draftFromJob({ jobs: new JobStore(db), events: new EventLog(db) }, target as string, skillsDir);
    if (!result.ok) {
      console.error(result.reason);
      return 1;
    }
    console.log(`Draft written: ${result.path}\nRead it, fix the description and add how to read each result, then: pnpm skills approve ${result.name}`);
    if (result.truncated) console.warn('The trace was cut off at its limit, so the draft may be missing the end of the run.');
    return 0;
  } finally {
    await db.close();
  }
}

process.exitCode = await main(process.argv.slice(2));
