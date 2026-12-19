import type { HarnessTool, LlmClient, PlannedStep, Step, Summarizer, TaskState } from './types.js';

export interface ContextBudget {
  /** Character budget for raw step history sent to the model (a cheap token proxy). */
  readonly maxChars: number;
  /** Most recent finished steps that always stay verbatim. */
  readonly keepRecent: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = { maxChars: 4_000, keepRecent: 3 };

const FINISHED = new Set(['succeeded', 'failed']);

export function renderStep(step: Step): string {
  const parts = [`${step.id} ${step.tool} ${JSON.stringify(step.input)} -> ${step.status}`];
  if (step.attempts > 1) parts.push(`attempts=${step.attempts}`);
  if (step.error !== undefined) parts.push(`error=${step.error}`);
  if (step.observation !== undefined) parts.push(`observation=${JSON.stringify(step.observation)}`);
  return `- ${parts.join(' ')}`;
}

/**
 * Facts that survive compaction regardless of what the summarizer returns: every executed
 * write with its approved payload hash, and every failure reason.
 */
export function renderFacts(task: TaskState): string {
  const writes = task.steps
    .filter((step) => step.write)
    .map((step) => {
      const w = step.write!;
      return `- ${step.id} ${step.tool} proposal=${w.proposalId} payloadHash=${w.payloadHash} approvedBy=${w.approvedBy} readBack=${w.verification}`;
    });
  const failures = task.steps
    .filter((step) => step.error !== undefined)
    .map((step) => `- ${step.id} ${step.tool}: ${step.error}`);
  return [
    'Executed writes (kept verbatim):',
    ...(writes.length ? writes : ['- none']),
    'Failures (kept verbatim):',
    ...(failures.length ? failures : ['- none']),
  ].join('\n');
}

function uncompactedHistory(task: TaskState): Step[] {
  const compacted = new Set(task.context.compactedStepIds);
  return task.steps.filter((step) => FINISHED.has(step.status) && !compacted.has(step.id));
}

export function renderContext(task: TaskState, tools: readonly HarnessTool[]): string {
  const recent = uncompactedHistory(task).map(renderStep);
  return [
    `Goal: ${task.goal}`,
    'Tools:',
    ...tools.map((tool) => `- ${tool.name} (${tool.kind}): ${tool.description}`),
    `Summary of earlier steps: ${task.context.summary ?? 'none'}`,
    renderFacts(task),
    'Recent steps:',
    ...(recent.length ? recent : ['- none']),
  ].join('\n');
}

/**
 * Summarizes the oldest finished steps once the verbatim history exceeds the budget,
 * keeping the last `keepRecent` finished steps as-is. Returns the ids it compacted.
 */
export async function compactIfNeeded(
  task: TaskState,
  budget: ContextBudget,
  summarizer: Summarizer,
): Promise<{ stepIds: string[]; beforeChars: number; afterChars: number } | null> {
  const history = uncompactedHistory(task);
  const beforeChars = history.map(renderStep).join('\n').length;
  if (beforeChars <= budget.maxChars || history.length <= budget.keepRecent) return null;

  const older = history.slice(0, history.length - budget.keepRecent);
  const summary = await summarizer.summarize({
    ...(task.context.summary !== undefined ? { previousSummary: task.context.summary } : {}),
    steps: older,
  });
  task.context.summary = summary;
  task.context.compactedStepIds.push(...older.map((step) => step.id));
  const afterChars = uncompactedHistory(task).map(renderStep).join('\n').length;
  return { stepIds: older.map((step) => step.id), beforeChars, afterChars };
}

export function createLlmSummarizer(llm: LlmClient): Summarizer {
  return {
    async summarize({ previousSummary, steps }) {
      return llm.complete({
        purpose: 'summarize',
        system: 'Summarize agent step history in a few sentences. Keep numbers, ids and outcomes.',
        prompt: [`Previous summary: ${previousSummary ?? 'none'}`, 'Steps:', ...steps.map(renderStep)].join('\n'),
      });
    },
  };
}

/** Parses `{"steps":[...]}` out of a model reply and checks every step against the tool list. */
export function parsePlan(text: string, tools: readonly HarnessTool[]): PlannedStep[] {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('model reply contains no JSON object');
  const parsed = JSON.parse(text.slice(start, end + 1)) as { steps?: unknown };
  if (!Array.isArray(parsed.steps)) throw new Error('model reply has no "steps" array');
  const names = new Set(tools.map((tool) => tool.name));
  return parsed.steps.map((raw, index) => {
    const step = raw as { tool?: unknown; input?: unknown; description?: unknown };
    if (typeof step.tool !== 'string' || !names.has(step.tool)) {
      throw new Error(`step ${index} uses unknown tool ${JSON.stringify(step.tool)}`);
    }
    const input = step.input ?? {};
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new Error(`step ${index} input must be an object`);
    }
    const description = typeof step.description === 'string' ? step.description : step.tool;
    return { tool: step.tool, input: input as Record<string, unknown>, description };
  });
}
