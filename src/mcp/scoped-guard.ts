import { randomUUID } from 'node:crypto';
import { ProposalNotFoundError, UnauthorizedScopeError } from '../errors.js';
import type { ApprovalGate } from '../gate.js';
import { deepClone, deepFreeze } from '../hash.js';
import type { ActionProposal, Actor, AuditEvent, ExecutionReceipt } from '../types.js';

export interface ScopedTokenPrincipal {
  readonly tokenId: string;
  readonly actor: Actor;
  readonly scopes: readonly string[];
}

export type TokenResolver = (
  token: string,
) => Promise<ScopedTokenPrincipal | null> | ScopedTokenPrincipal | null;

export interface ReadToolDefinition<
  TInput = Record<string, unknown>,
  TOutput = unknown,
> {
  readonly name: string;
  readonly kind: 'read';
  readonly description: string;
  readonly requiredScopes: readonly string[];
  readonly inputSchema?: Record<string, unknown>;
  readonly handler: (
    input: TInput,
    principal: ScopedTokenPrincipal,
  ) => Promise<TOutput> | TOutput;
}

export interface WriteToolProposalDraft<TPayload = Record<string, unknown>> {
  readonly idempotencyKey: string;
  readonly actionType: string;
  readonly targetResource: string;
  readonly summary: string;
  readonly payload: TPayload;
  readonly beforeState?: Record<string, unknown>;
  readonly afterState?: Record<string, unknown>;
  readonly ttlMs?: number;
  readonly expiresAt?: string;
}

/**
 * Write tools intentionally cannot define a direct execution handler.
 * They map inputs into an ApprovalGate proposal so external AI clients
 * cannot bypass human review to mutate target systems.
 */
export interface WriteToolDefinition<
  TInput = Record<string, unknown>,
  TPayload = Record<string, unknown>,
> {
  readonly name: string;
  readonly kind: 'write';
  readonly description: string;
  readonly requiredScopes: readonly string[];
  readonly inputSchema?: Record<string, unknown>;
  readonly buildProposal: (
    input: TInput,
    principal: ScopedTokenPrincipal,
  ) => Promise<WriteToolProposalDraft<TPayload>> | WriteToolProposalDraft<TPayload>;
}

export type McpToolDefinition =
  | ReadToolDefinition<Record<string, unknown>, unknown>
  | WriteToolDefinition<Record<string, unknown>, Record<string, unknown>>;

export interface McpToolDescriptor {
  readonly name: string;
  readonly kind: 'read' | 'write';
  readonly description: string;
  readonly requiredScopes: readonly string[];
  readonly inputSchema?: Record<string, unknown>;
}

export type McpToolInvocationResult =
  | {
      readonly kind: 'read';
      readonly toolName: string;
      readonly data: unknown;
    }
  | {
      readonly kind: 'proposal';
      readonly toolName: string;
      readonly proposal: ActionProposal;
      readonly message: string;
    };

export type McpAuditEventType =
  | 'mcp.read.executed'
  | 'mcp.write.proposed'
  | 'mcp.proposal.inspected'
  | 'mcp.access.denied';

export interface McpAuditEntry {
  readonly id: string;
  readonly sequence: number;
  readonly eventType: McpAuditEventType;
  readonly toolName: string;
  readonly tokenId?: string;
  readonly actorId?: string;
  readonly timestamp: string;
  readonly proposalId?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ProposalStatusSnapshot {
  readonly proposal: ActionProposal;
  readonly receipt?: ExecutionReceipt;
  readonly auditTrail: readonly AuditEvent[];
}

export interface ScopedMcpGuardOptions {
  readonly gate: ApprovalGate;
  readonly resolveToken: TokenResolver;
  readonly tools?: readonly McpToolDefinition[];
  readonly statusTool?: {
    readonly enabled?: boolean;
    readonly name?: string;
    readonly requiredScopes?: readonly string[];
  };
  readonly now?: () => Date;
  readonly generateId?: (prefix: string) => string;
  readonly onAuditEvent?: (entry: McpAuditEntry) => void | Promise<void>;
}

function hasAllScopes(
  granted: readonly string[],
  required: readonly string[],
): boolean {
  if (required.length === 0) {
    return true;
  }
  const set = new Set(granted);
  return required.every((scope) => set.has(scope));
}

function defaultGenerateId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

/**
 * Token-scoped MCP tool registry and guard.
 * Filters tool visibility by token scopes, executes read tools with audit logging,
 * and routes all write tools exclusively to `ApprovalGate.propose()`.
 */
export class ScopedMcpToolRegistry {
  private readonly gate: ApprovalGate;
  private readonly resolveToken: TokenResolver;
  private readonly tools = new Map<string, McpToolDefinition>();
  private readonly auditLog: McpAuditEntry[] = [];
  private readonly now: () => Date;
  private readonly generateId: (prefix: string) => string;
  private readonly onAuditEvent?: (entry: McpAuditEntry) => void | Promise<void>;

  constructor(options: ScopedMcpGuardOptions) {
    this.gate = options.gate;
    this.resolveToken = options.resolveToken;
    this.now = options.now ?? (() => new Date());
    this.generateId = options.generateId ?? defaultGenerateId;
    this.onAuditEvent = options.onAuditEvent;

    if (options.tools) {
      for (const tool of options.tools) {
        this.registerTool(tool);
      }
    }

    if (options.statusTool?.enabled !== false) {
      const statusToolName = options.statusTool?.name ?? 'approval_get_proposal';
      if (!this.tools.has(statusToolName)) {
        const requiredScopes = options.statusTool?.requiredScopes ?? [];
        this.registerReadTool<{ proposalId: string }, ProposalStatusSnapshot>({
          name: statusToolName,
          kind: 'read',
          description:
            'Inspect the current approval status, execution receipt, and audit trail for a proposal.',
          requiredScopes,
          inputSchema: {
            type: 'object',
            properties: {
              proposalId: { type: 'string' },
            },
            required: ['proposalId'],
          },
          handler: async (input) => {
            const proposal = await this.gate.getProposal(input.proposalId);
            if (!proposal) {
              throw new ProposalNotFoundError(input.proposalId);
            }
            const auditTrail = await this.gate.getAuditTrail(input.proposalId);
            return {
              proposal,
              ...(proposal.receipt ? { receipt: proposal.receipt } : {}),
              auditTrail,
            };
          },
        });
      }
    }
  }

  registerReadTool<TInput = Record<string, unknown>, TOutput = unknown>(
    tool: ReadToolDefinition<TInput, TOutput>,
  ): this {
    this.registerTool(tool as unknown as McpToolDefinition);
    return this;
  }

  registerWriteTool<
    TInput = Record<string, unknown>,
    TPayload = Record<string, unknown>,
  >(tool: WriteToolDefinition<TInput, TPayload>): this {
    this.registerTool(tool as unknown as McpToolDefinition);
    return this;
  }

  registerTool(tool: McpToolDefinition): this {
    if (!tool.name || tool.name.trim().length === 0) {
      throw new TypeError('Tool name must be a non-empty string.');
    }
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is already registered.`);
    }
    this.tools.set(tool.name, tool);
    return this;
  }

  async listTools(token: string): Promise<readonly McpToolDescriptor[]> {
    const principal = await this.authenticate(token, 'tools/list');
    const visible: McpToolDescriptor[] = [];

    for (const tool of this.tools.values()) {
      if (hasAllScopes(principal.scopes, tool.requiredScopes)) {
        visible.push({
          name: tool.name,
          kind: tool.kind,
          description: tool.description,
          requiredScopes: [...tool.requiredScopes],
          ...(tool.inputSchema !== undefined
            ? { inputSchema: deepClone(tool.inputSchema) }
            : {}),
        });
      }
    }

    return deepFreeze(visible);
  }

  async invokeTool(
    token: string,
    toolName: string,
    input: Record<string, unknown> = {},
  ): Promise<McpToolInvocationResult> {
    const principal = await this.authenticate(token, toolName);
    const tool = this.tools.get(toolName);

    if (!tool) {
      await this.recordAudit({
        eventType: 'mcp.access.denied',
        toolName,
        tokenId: principal.tokenId,
        actorId: principal.actor.id,
        details: { reason: 'tool_not_found' },
      });
      throw new UnauthorizedScopeError(
        `Tool "${toolName}" is not available to token "${principal.tokenId}".`,
        [],
        principal.scopes,
      );
    }

    if (!hasAllScopes(principal.scopes, tool.requiredScopes)) {
      await this.recordAudit({
        eventType: 'mcp.access.denied',
        toolName,
        tokenId: principal.tokenId,
        actorId: principal.actor.id,
        details: {
          reason: 'missing_scope',
          requiredScopes: [...tool.requiredScopes],
          grantedScopes: [...principal.scopes],
        },
      });
      throw new UnauthorizedScopeError(
        `Token "${principal.tokenId}" lacks required scopes [${tool.requiredScopes.join(', ')}] for tool "${toolName}".`,
        tool.requiredScopes,
        principal.scopes,
      );
    }

    if (tool.kind === 'read') {
      const data = await tool.handler(input, principal);
      await this.recordAudit({
        eventType: 'mcp.read.executed',
        toolName,
        tokenId: principal.tokenId,
        actorId: principal.actor.id,
        details: { inputKeys: Object.keys(input).sort() },
      });
      return {
        kind: 'read',
        toolName,
        data,
      };
    }

    const draft = await tool.buildProposal(input, principal);
    const proposal = await this.gate.propose({
      ...draft,
      submittedBy: principal.actor,
    });

    await this.recordAudit({
      eventType: 'mcp.write.proposed',
      toolName,
      tokenId: principal.tokenId,
      actorId: principal.actor.id,
      proposalId: proposal.id,
      details: {
        idempotencyKey: proposal.idempotencyKey,
        actionType: proposal.actionType,
        targetResource: proposal.targetResource,
        payloadHash: proposal.payloadHash,
      },
    });

    return {
      kind: 'proposal',
      toolName,
      proposal,
      message: `Write tool "${toolName}" created pending proposal "${proposal.id}". Human approval is required before execution.`,
    };
  }

  async getProposalStatus(
    token: string,
    proposalId: string,
  ): Promise<ProposalStatusSnapshot> {
    const principal = await this.authenticate(token, 'approval/get_proposal');
    const proposal = await this.gate.getProposal(proposalId);
    if (!proposal) {
      throw new ProposalNotFoundError(proposalId);
    }

    const auditTrail = await this.gate.getAuditTrail(proposalId);
    await this.recordAudit({
      eventType: 'mcp.proposal.inspected',
      toolName: 'approval/get_proposal',
      tokenId: principal.tokenId,
      actorId: principal.actor.id,
      proposalId: proposal.id,
      details: { status: proposal.status },
    });

    return deepFreeze(
      deepClone({
        proposal,
        ...(proposal.receipt ? { receipt: proposal.receipt } : {}),
        auditTrail,
      }),
    );
  }

  getAuditLog(): readonly McpAuditEntry[] {
    return deepFreeze(deepClone(this.auditLog));
  }

  private async authenticate(
    token: string,
    toolName: string,
  ): Promise<ScopedTokenPrincipal> {
    const principal = await this.resolveToken(token);
    if (!principal) {
      await this.recordAudit({
        eventType: 'mcp.access.denied',
        toolName,
        details: { reason: 'invalid_token' },
      });
      throw new UnauthorizedScopeError('Invalid or expired scoped token.');
    }
    return principal;
  }

  private async recordAudit(
    partial: Omit<McpAuditEntry, 'id' | 'sequence' | 'timestamp'>,
  ): Promise<McpAuditEntry> {
    const entry: McpAuditEntry = deepFreeze(
      deepClone({
        ...partial,
        id: this.generateId('mcpevt'),
        sequence: this.auditLog.length + 1,
        timestamp: this.now().toISOString(),
      }),
    );
    this.auditLog.push(entry);
    if (this.onAuditEvent) {
      await this.onAuditEvent(entry);
    }
    return entry;
  }
}

export function createApprovalMcpGuard(
  options: ScopedMcpGuardOptions,
): ScopedMcpToolRegistry {
  return new ScopedMcpToolRegistry(options);
}
