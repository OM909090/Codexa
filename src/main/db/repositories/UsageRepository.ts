import type Database from 'better-sqlite3'

export interface UsageRow {
  session_id: string
  input_tokens: number
  output_tokens: number
  cost_usd: number
  updated_at: number
}

export interface UsageSummary {
  input_tokens: number
  output_tokens: number
  cost_usd: number
}

const PRICING: Record<string, { input: number; output: number }> = {
  'anthropic/claude-opus-4':          { input: 15.0,  output: 75.0 },
  'anthropic/claude-sonnet-4':        { input: 3.0,   output: 15.0 },
  'anthropic/claude-haiku-4.5':       { input: 0.8,   output: 4.0  },
  'anthropic/claude-3-5-sonnet':      { input: 3.0,   output: 15.0 },
  'anthropic/claude-3-haiku':         { input: 0.25,  output: 1.25 },
  'openai/gpt-4o':                    { input: 5.0,   output: 15.0 },
  'openai/gpt-4o-mini':               { input: 0.15,  output: 0.6  },
  'openai/gpt-4-turbo':               { input: 10.0,  output: 30.0 },
  'openai/o1':                        { input: 15.0,  output: 60.0 },
  'openai/o3-mini':                   { input: 1.1,   output: 4.4  },
  'google/gemini-2.5-pro':            { input: 3.5,   output: 10.5 },
  'google/gemini-2.5-flash':          { input: 0.15,  output: 0.6  },
  'meta-llama/llama-3.3-70b-instruct': { input: 0.12, output: 0.4 },
}

export function computeCost(model: string, inputTokens: number, outputTokens: number): number {
  const pricing = PRICING[model]
  if (!pricing) return 0
  return (inputTokens / 1_000_000) * pricing.input + (outputTokens / 1_000_000) * pricing.output
}

export class UsageRepository {
  constructor(private readonly db: Database.Database) {}

  record(sessionId: string, inputTokens: number, outputTokens: number, model?: string): void {
    const costUsd = model ? computeCost(model, inputTokens, outputTokens) : 0
    try {
      this.db.prepare(
        `INSERT INTO usage (session_id, input_tokens, output_tokens, cost_usd, updated_at)
         VALUES (?,?,?,?,?)
         ON CONFLICT(session_id) DO UPDATE SET
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cost_usd = cost_usd + excluded.cost_usd,
           updated_at = excluded.updated_at`
      ).run(sessionId, inputTokens, outputTokens, costUsd, Date.now())
    } catch (e) {
      console.error('UsageRepository.record:', e)
    }
  }

  get(sessionId: string): { input_tokens: number; output_tokens: number } | null {
    try {
      return this.db.prepare(
        'SELECT input_tokens, output_tokens FROM usage WHERE session_id = ?'
      ).get(sessionId) as { input_tokens: number; output_tokens: number } | null
    } catch {
      return null
    }
  }

  getTotal(): UsageSummary {
    try {
      const row = this.db.prepare(
        'SELECT COALESCE(SUM(input_tokens),0) as input_tokens, COALESCE(SUM(output_tokens),0) as output_tokens, COALESCE(SUM(cost_usd),0) as cost_usd FROM usage'
      ).get() as UsageSummary
      return row ?? { input_tokens: 0, output_tokens: 0, cost_usd: 0 }
    } catch {
      return { input_tokens: 0, output_tokens: 0, cost_usd: 0 }
    }
  }
}
