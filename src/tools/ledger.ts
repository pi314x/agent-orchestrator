import type { McpServer } from '@modelcontextprotocol/server';
import { countTokens } from '../ledger-tokens.js';
import type { LedgerRecorder } from '../ledger.js';

type Handler = (...args: unknown[]) => unknown;

const isError = (result: unknown): boolean => typeof result === 'object' && result !== null && (result as { isError?: unknown }).isError === true;

const contentOf = (result: unknown): unknown =>
  typeof result === 'object' && result !== null ? ((result as { content?: unknown }).content ?? '') : '';

/**
 * A view of `server` whose registered tools record, per call, the size of what they sent the parent model: the tool
 * name, the tokens of its result and whether it failed. Nothing else is read from the call: no arguments and no
 * result text reach the ledger. There is no baseline, because a tool of the orchestrator has no honest naive twin, so
 * this shows what the orchestrator costs the parent's context and makes no saving claim.
 */
export function withLedger(server: McpServer, ledger: LedgerRecorder): McpServer {
  return new Proxy(server, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (property !== 'registerTool') return typeof value === 'function' ? value.bind(target) : value;
      return (name: string, config: unknown, handler: Handler) =>
        (target.registerTool as unknown as (...args: unknown[]) => unknown).call(target, name, config, async (...args: unknown[]) => {
          const result = await handler(...args);
          ledger.record({ kind: name, sent: countTokens(JSON.stringify(contentOf(result))), meta: { error: isError(result) } });
          return result;
        });
    }
  });
}
