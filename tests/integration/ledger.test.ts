import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, describe, expect, it } from 'vitest';
import { startHttpServer, type HttpServerHandle } from '../../src/http.js';
import { ledgerFromEnv, type LedgerRecorder } from '../../src/ledger.js';
import { createServerFactory } from '../../src/server.js';
import type { Services } from '../../src/services.js';
import { closeServices, testServices } from '../helpers.js';

interface Line {
  layer: string;
  kind: string;
  sent: number;
  baseline?: number;
  counter: string;
  meta?: Record<string, number | string | boolean>;
}

const dirs: string[] = [];
const open: { services: Services; server: HttpServerHandle; client: Client }[] = [];

afterAll(async () => {
  for (const { services, server, client } of open) {
    await client.close();
    await server.close();
    await closeServices(services);
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function start(ledger?: LedgerRecorder) {
  const services = await testServices({ profile: 'standard', ...(ledger !== undefined && { ledger }) });
  const server = await startHttpServer({
    factory: createServerFactory({ services, startedAt: Date.now() }),
    config: { httpHost: '127.0.0.1', httpPort: 0 },
    logger: services.logger
  });
  const client = new Client({ name: 'ledger-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
  open.push({ services, server, client });
  return client;
}

function ledgerFile() {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-ledger-'));
  dirs.push(dir);
  const file = join(dir, 'ledger.jsonl');
  const ledger = ledgerFromEnv('orchestrator', 'heuristic-v1', { CTX_LEDGER_FILE: file, CTX_LEDGER_SESSION: 'test-session' });
  const lines = (): Line[] => {
    try {
      return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Line);
    } catch {
      return [];
    }
  };
  return { dir, file, ledger, lines };
}

describe('the ledger', () => {
  it('records what delegate sent the parent, with the sub-agent usage as a fact and no baseline', async () => {
    const { file, ledger, lines } = ledgerFile();
    const client = await start(ledger);
    const result = await client.callTool({ name: 'delegate', arguments: { instruction: 'summarize the release', template: 'summarizer' } });
    expect((result.structuredContent as { completed: boolean }).completed).toBe(true);

    const [line] = lines();
    expect(lines()).toHaveLength(1);
    expect(line).toMatchObject({ layer: 'orchestrator', kind: 'delegate', counter: 'heuristic-v1', meta: { state: 'succeeded', completed: true } });
    expect(line!.sent).toBeGreaterThan(0);
    expect(line).not.toHaveProperty('baseline');
    // The instruction and the result are content; only counts and ids may reach the ledger.
    expect(readFileSync(file, 'utf8')).not.toContain('summarize the release');
  });

  it('records every other tool by name with the size of its result and whether it failed, and nothing else', async () => {
    const { file, ledger, lines } = ledgerFile();
    const client = await start(ledger);
    await client.callTool({ name: 'job_list', arguments: {} });
    const missing = await client.callTool({ name: 'job_get', arguments: { jobId: 'secret-job-id-123' } });
    expect(missing.isError).toBe(true);

    const [list, get] = lines();
    expect(lines()).toHaveLength(2);
    expect(list).toMatchObject({ layer: 'orchestrator', kind: 'job_list', meta: { error: false } });
    expect(get).toMatchObject({ kind: 'job_get', meta: { error: true } });
    expect(list!.sent).toBeGreaterThan(0);
    // No baseline: a tool of the orchestrator has no honest naive twin, so this is a cost and no saving claim.
    expect(list).not.toHaveProperty('baseline');
    expect(readFileSync(file, 'utf8')).not.toContain('secret-job-id-123');
  });

  it('does not count delegate twice: it records its own event and is left out of the generic one', async () => {
    const { ledger, lines } = ledgerFile();
    const client = await start(ledger);
    await client.callTool({ name: 'delegate', arguments: { instruction: 'once only', template: 'summarizer' } });
    expect(lines().map((line) => line.kind)).toEqual(['delegate']);
  });

  it('records a call that returns before the job finishes, as not completed', async () => {
    const { ledger, lines } = ledgerFile();
    const client = await start(ledger);
    await client.callTool({ name: 'delegate', arguments: { instruction: 'run in the background', template: 'summarizer', wait: false } });
    expect(lines()[0]?.meta).toMatchObject({ completed: false });
  });

  it('never fails a delegation because the ledger cannot be written', async () => {
    const { dir } = ledgerFile();
    const blocker = join(dir, 'a-file');
    writeFileSync(blocker, '');
    const ledger = ledgerFromEnv('orchestrator', 'heuristic-v1', { CTX_LEDGER_FILE: join(blocker, 'ledger.jsonl') });
    const client = await start(ledger);
    const result = await client.callTool({ name: 'delegate', arguments: { instruction: 'still works', template: 'summarizer' } });
    expect(result.isError).not.toBe(true);
    expect((result.structuredContent as { completed: boolean }).completed).toBe(true);
    expect(ledger?.dropped).toBe(1);
  });

  it('is off, and writes nothing, when no ledger is given', async () => {
    const client = await start();
    const result = await client.callTool({ name: 'delegate', arguments: { instruction: 'no ledger', template: 'summarizer' } });
    expect((result.structuredContent as { completed: boolean }).completed).toBe(true);
  });
});
