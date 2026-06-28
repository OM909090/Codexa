import { ToolRegistry } from './ToolRegistry'
import type { ToolDefinition } from '../types'
import type { ApprovalService } from '../../chat/ApprovalService'

export class ToolService {
  readonly registry: ToolRegistry

  constructor(registry?: ToolRegistry) {
    this.registry = registry ?? new ToolRegistry()
  }

  get master(): ToolRegistry {
    return this.registry
  }

  filteredRegistry(
    allowedTools: string[] | undefined,
    approvalService?: ApprovalService,
    policy?: 'auto' | 'confirm-destructive' | 'confirm-all'
  ): ToolRegistry {
    const r = new ToolRegistry()
    for (const t of this.registry.list()) {
      if (!allowedTools || allowedTools.includes(t.name)) r.register(t)
    }
    if (approvalService && policy) {
      approvalService.installGate(r, policy)
    }
    return r
  }

  register(tool: ToolDefinition): void {
    this.registry.register(tool)
  }

  registerAll(tools: ToolDefinition[]): void {
    this.registry.registerAll(tools)
  }

  unregisterByPrefix(prefix: string): void {
    this.registry.unregisterByPrefix(prefix)
  }

  list(): ToolDefinition[] {
    return this.registry.list()
  }
}
