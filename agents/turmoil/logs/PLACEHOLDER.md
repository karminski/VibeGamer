# Agent run logs (not committed)

Autoplay / play sessions write here:

```text
agents/turmoil/logs/runs/<yyyyMMdd-HHmmss-mmm>/
  events.jsonl
  summary.json
  step-*-reasoning.txt
  ...
```

Created automatically when you run `npm start` or `npm run autoplay`.

Do not commit run logs — they grow quickly and may contain prompt/state dumps.
