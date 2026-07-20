# Agent memory root (runtime data not committed)

Parent directory for autoplay memory sessions.

```text
agents/turmoil/memory/
  sessions/<session-id>/   # active session data (see sessions/PLACEHOLDER.md)
```

Configured via `AGENT_MEMORY_DIR` (default: this folder).

Legacy loose files (`hypotheses.json`, `games.jsonl`, …) may appear here during older runs; prefer `sessions/<id>/`.

All contents under this tree are gitignored except the PLACEHOLDER files.
