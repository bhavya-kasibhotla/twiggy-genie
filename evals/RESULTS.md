# Eval results

Model: gemini-3.5-flash-lite. Run on 2026-12-25.

| Metric | Value |
|---|---|
| Intents completed | 10 of 12 |
| Task success | 9/10 (90%) |
| Requests with no matching dish in the data | 1 |
| Constraint violations | 0 |
| Average tool calls | 3.5 |
| Average latency | 8.1 s |
| Estimated cost (paid-tier prices) | $0.0690 |

## Failures
- #5 "order 10 paneer biryanis for the office": nothing matches in the data, but Genie did not clearly say so
- #11 "make it two": error: fetch failed
- #12 "egg fried rice please": error: fetch failed
