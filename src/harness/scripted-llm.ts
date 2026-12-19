import type { LlmClient, LlmRequest } from './types.js';

export type ScriptedReply = string | { readonly steps: readonly unknown[] };

/**
 * Deterministic LlmClient for tests, examples and offline runs. The handler sees each request
 * and its zero-based call index; every request is kept in `requests` for assertions.
 */
export class ScriptedLlmClient implements LlmClient {
  readonly requests: LlmRequest[] = [];

  constructor(private readonly handler: (request: LlmRequest, callIndex: number) => ScriptedReply) {}

  async complete(request: LlmRequest): Promise<string> {
    this.requests.push(request);
    const reply = this.handler(request, this.requests.length - 1);
    return typeof reply === 'string' ? reply : JSON.stringify(reply);
  }
}
