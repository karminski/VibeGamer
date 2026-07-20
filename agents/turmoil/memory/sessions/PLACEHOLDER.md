# Memory sessions (not committed)

Each autoplay process uses one session directory:

```text
agents/turmoil/memory/sessions/<id>/
  hypotheses.json
  games.jsonl
  iterations.jsonl
  meta.json
```

## Create / continue

```bash
npm run autoplay -- --fresh              # new session
npm run autoplay -- --fresh my-exp       # named session
npm run autoplay -- --memory my-exp      # continue existing
npm run autoplay -- --list
```

Session ids are local experiment state (hypotheses, validation outcomes). Keep them out of git; share exports manually if needed.
