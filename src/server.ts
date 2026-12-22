import { buildApp } from "./app.ts";
import { openDb } from "./db.ts";
import { seed } from "./seed.ts";

const db = await openDb(process.env.DATABASE_URL, "./.data");
await seed(db);
const port = Number(process.env.PORT ?? 3000);
buildApp(db).listen(port, () => console.log(`Twiggy on http://localhost:${port}  (MCP at /mcp)`));
