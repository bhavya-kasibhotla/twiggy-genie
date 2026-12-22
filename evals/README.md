# Twiggy Genie

## Run
    npm install
    npm run dev      # http://localhost:3000, MCP at /mcp
    npm test

Uses an embedded Postgres by default; set DATABASE_URL for Neon or Supabase.

## Genie (chat)
    cp .env.example .env    # then put your Gemini key in .env
    npm run dev             # open http://localhost:3000
Optional: GEMINI_MODEL (default gemini-3.8-flash).

## Evals
    npm run eval        # all 40 intents; saves evals/RESULTS.md
    npm run eval 3      # quick check with the first 3

## Get a test token
    curl -X POST http://localhost:3000/api/eval/token -H 'content-type: application/json' \
      -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'

Use it as `Authorization: Bearer <token>` in MCP Inspector (`npx @modelcontextprotocol/inspector`, transport: Streamable HTTP).

## Status
Done: auth, ordering logic, REST API, MCP server, Genie chat, guardrails, tests.
To do: live order tracking, evals, deployment, ARCHITECTURE.md.
