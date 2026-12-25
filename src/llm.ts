/** Minimal Gemini client over REST: streams text, collects tool calls. */
export interface Part { text?: string; functionCall?: { id?: string; name: string; args?: any }; functionResponse?: any; thoughtSignature?: string; thought?: boolean }
export interface Content { role: "user" | "model"; parts: Part[] }
export interface ToolDecl { name: string; description?: string; parametersJsonSchema: unknown }
export interface Usage { input: number; output: number }
export type Llm = (system: string, contents: Content[], tools: ToolDecl[], onText: (t: string) => void) =>
  Promise<{ parts: Part[]; usage: Usage }>;

export const gemini: Llm = async (system, contents, tools, onText) => {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not set");
  const model = process.env.GEMINI_MODEL ?? "gemini-3.8-flash";
  const body = JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, tools: [{ functionDeclarations: tools }] });

  let res: Response;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
      { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body });
    if (res.ok) break;
    const text = await res.text();
    // A per-day quota will not clear by waiting a few seconds, so fail fast with a clear message.
    if (res.status === 429 && /PerDay/i.test(text)) throw new Error("Genie has used up its AI quota for today. Please try again tomorrow.");
    if (![429, 500, 503].includes(res.status) || attempt >= 4) {
      console.error(`Gemini ${res.status}: ${text.slice(0, 300)}`);
      throw new Error(res.status === 429 || res.status === 503
        ? "Genie is very busy right now. Please try again in a minute."
        : `Genie could not reach its AI service (error ${res.status}).`);
    }
    // Per-minute limits: wait as long as Gemini asks (e.g. "retryDelay": "23s"), else back off.
    const asked = Number(text.match(/"retryDelay":\s*"(\d+(?:\.\d+)?)s"/)?.[1]);
    const waitMs = Number.isFinite(asked) ? Math.min(asked + 1, 60) * 1000 : 2 ** attempt * 3000;
    await new Promise((r) => setTimeout(r, waitMs));
  }

  const parts: Part[] = [];
  let usage: Usage = { input: 0, output: 0 };
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of res.body as any) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = JSON.parse(line.slice(5));
      for (const p of (data.candidates?.[0]?.content?.parts ?? []) as Part[]) {
        parts.push(p); // kept unchanged: Gemini requires thoughtSignature to be sent back
        if (p.text && !p.thought) onText(p.text);
      }
      const u = data.usageMetadata;
      if (u) usage = { input: u.promptTokenCount ?? 0, output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
    }
  }
  if (!parts.length) throw new Error("Gemini returned an empty reply");
  return { parts, usage };
};
