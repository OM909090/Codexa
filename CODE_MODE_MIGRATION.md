# Code Mode migration

## Preserve three distinct features

1. Existing **Code workspace** routing, including collaborative team work, stays in place.
2. Existing **MCP Code Mode** uses compact discovery, `find_mcp_tools`, `load_tools`, explicit single-tool/domain/server selectors and the existing engine/workspace exceptions. The visibility predicate moved into `agent/codeMode.ts`. A blanket MCP load is not permission to expose every schema.
3. New **`code_batch`** is an optional declarative read composition, not an unrestricted language runtime. It does not replace native parallel calls or install a service.

## Contract

`Orchestrator` consults `RunOptions.codeMode` before the persisted toggle. Only `code`/`assistant` runs without a live role or a team prompt qualify. No compact/minimal tier; all three constituent tools must already be offered, non-destructive and parallel-safe; an existing registered name prevents injection. The batch must have been offered **this step**. The host validates the entire strict Zod plan before dispatching the first read.

```json
{
  "operations": [
    { "tool": "list_dir" },
    { "tool": "read_file", "path": "app.ts", "offset": 1, "limit": 80 },
    { "tool": "search_files", "query": "greeting", "mode": "content", "maxResults": 10 }
  ]
}
```

One to four operations, executed in order. No nested plans, dynamic code, arbitrary imports, writes, commands, MCP invocations, credentials or network operations in the grammar. Path fields are bounded at 1,024 characters; the native tools still enforce actual roots. Query length is at most 512, explicit read limits at most 500 lines and search limits at most 50. Every operation has a child ID, re-enters the ordinary gate, and shares cancellation and a 30-second deadline. Output retains order, status, truncation indicator and available evidence. Each returned preview is bounded to 16,000 characters. An invalid plan runs nothing. A denied read marks the batch as failed without erasing the other statuses. Aborted work leaves later reads skipped; a non-cooperative operation may still settle.

## Choice and rollback

The fixture in `agent-code-mode.test.ts` compares identical reads in a real temporary project with a scripted provider. Both parallel and batch require two requests; the native parallel variant used **less** input and fewer result bytes. See [measurements](AGENT_RELIABILITY_BENCHMARK.md). Prefer native parallel calls on capable providers. Use the bounded plan when explicit ordered statuses or single-call composition helps. No universal savings claim, performance-based auto-switch or new default.

Turn Code Mode off to remove the virtual definition and selector-specific behavior. No new process, package, database table or migration is needed for this feature. Prior transcripts remain data; a historical batch is not executable authority. A future general code executor would need a separate isolation design and real containment tests; no such facility was added here.
