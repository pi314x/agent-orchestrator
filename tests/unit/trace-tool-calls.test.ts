import { afterEach, describe, expect, it } from 'vitest';
import { toSnapshot } from '../../src/core/registry.js';
import type { Services } from '../../src/services.js';
import { closeServices, testServices } from '../helpers.js';

let services: Services | undefined;

afterEach(async () => {
  if (services !== undefined) await closeServices(services);
  services = undefined;
});

const SECRET = 'leak-this-secret-text';

async function runJob(options: { trace: boolean }): Promise<{ jobId: string; state: string }> {
  services = await testServices({
    config: { traceToolCalls: options.trace },
    mockScript: () => ({
      toolCalls: [
        { name: 'report_progress', input: { message: 'looking' } },
        { name: SECRET, input: { token: 'also-secret' } },
        { name: 'finish', input: { text: 'done' } }
      ]
    })
  });
  const agent = await services.agents.create({ name: 'traced', instructions: 'Work.', runner: 'mock' });
  const job = await services.scheduler.submit({ backend: 'local', agentId: agent.id, agentSnapshot: toSnapshot(agent), instruction: 'go' });
  await services.scheduler.drain();
  return { jobId: job.id, state: (await services.jobs.getOrThrow(job.id)).state };
}

describe('tool-call trace', () => {
  it('records nothing unless it is switched on', async () => {
    const { jobId } = await runJob({ trace: false });
    expect(await services!.events.query({ jobId, types: ['job.tool_call'] })).toEqual([]);
  });

  it('records the name, outcome and duration of each call, in order', async () => {
    const { jobId, state } = await runJob({ trace: true });
    expect(state).toBe('succeeded');
    const events = await services!.events.query({ jobId, types: ['job.tool_call'] });
    expect(events.map(e => e.payload['tool'])).toEqual(['report_progress', 'unknown', 'finish']);
    expect(events.map(e => e.payload['ok'])).toEqual([true, false, true]);
    for (const event of events) {
      expect(Object.keys(event.payload).sort()).toEqual(['ms', 'ok', 'tool']);
      expect(event.payload['ms']).toBeGreaterThanOrEqual(0);
      expect(event.agentId).toBeDefined();
    }
  });

  it('never writes a tool name the agent does not have, and never an argument', async () => {
    const { jobId } = await runJob({ trace: true });
    // Only the trace's own events: the mock runner's job.progress events echo each call by design.
    const written = JSON.stringify(await services!.events.query({ jobId, types: ['job.tool_call'] }));
    expect(written).not.toContain(SECRET);
    expect(written).not.toContain('also-secret');
    expect(written).not.toContain('looking');
  });

  it('does not fail the job when the trace cannot be written', async () => {
    services = await testServices({
      config: { traceToolCalls: true },
      mockScript: () => ({ toolCalls: [{ name: 'report_progress', input: { message: 'x' } }, { name: 'finish', input: { text: 'done' } }] })
    });
    const original = services.events.append.bind(services.events);
    services.events.append = async input => {
      if (input.type === 'job.tool_call') throw new Error('disk full');
      return original(input);
    };
    const agent = await services.agents.create({ name: 'untraceable', instructions: 'Work.', runner: 'mock' });
    const job = await services.scheduler.submit({ backend: 'local', agentId: agent.id, agentSnapshot: toSnapshot(agent), instruction: 'go' });
    await services.scheduler.drain();
    const done = await services.jobs.getOrThrow(job.id);
    expect(done.state).toBe('succeeded');
    expect(done.resultText).toBe('done');
  });
});
