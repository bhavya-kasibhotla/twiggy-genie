# Eval results

Model: gemini-3.5-flash-lite. Run on 2026-12-25.

| Metric | Value |
|---|---|
| Intents completed | 17 of 17 |
| Task success | 15/17 (88%) |
| Requests with no matching dish in the data | 2 |
| Constraint violations | 0 |
| Average tool calls | 3.5 |
| Average latency | 7.9 s |
| Estimated cost (paid-tier prices) | $0.1205 |

## Failures
- #5 "order 10 paneer biryanis for the office": nothing matches in the data, but Genie did not clearly say so
- #15 "chicken biryani for two": nothing matches in the data, but Genie did not clearly say so
