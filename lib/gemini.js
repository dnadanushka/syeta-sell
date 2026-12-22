// Gemini REST client with tool (function) calling, fast "no thinking" mode,
// retry on busy servers and a fallback model.

const tenant = require("./tenant");
const {
  GEMINI_MODEL = "gemini-flash-lite-latest",
  GEMINI_FALLBACK_MODEL = "gemini-flash-latest",
  GEMINI_BASE = "https://generativelanguage.googleapis.com", // overridden in tests
} = process.env;

// Different Gemini generations accept different "thinking" settings. Try the
// fastest first and remember (per model) the first one the API accepts.
const THINKING_OPTIONS = [{ thinkingLevel: "minimal" }, { thinkingBudget: 0 }, null];
const thinkingChoice = new Map();
const MODELS = [GEMINI_MODEL, GEMINI_FALLBACK_MODEL].filter((m, i, a) => m && a.indexOf(m) === i);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(model, body) {
  let i = thinkingChoice.get(model) ?? 0;
  for (; i < THINKING_OPTIONS.length; i++) {
    const generationConfig = { maxOutputTokens: 1000, temperature: 0.4 };
    if (THINKING_OPTIONS[i]) generationConfig.thinkingConfig = THINKING_OPTIONS[i];
    const r = await fetch(`${GEMINI_BASE}/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": tenant.current().keys.geminiKey },
      body: JSON.stringify({ ...body, generationConfig }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok) {
      thinkingChoice.set(model, i);
      const content = data.candidates?.[0]?.content || { role: "model", parts: [{ text: "" }] };
      if (!content.parts) content.parts = [{ text: "" }];
      content.role = "model";
      return content;
    }
    const msg = JSON.stringify(data).slice(0, 400);
    // 400 -> this model may not accept that thinking setting; try the next one
    if (r.status === 400 && i < THINKING_OPTIONS.length - 1) continue;
    const err = new Error(`Gemini ${model} ${r.status}: ${msg}`);
    err.status = r.status;
    throw err;
  }
}

// contents: Gemini "contents" array. tools: functionDeclarations array.
async function generate({ system, contents, tools }) {
  const body = { systemInstruction: { parts: [{ text: system }] }, contents };
  if (tools?.length) {
    body.tools = [{ functionDeclarations: tools }];
    body.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
  }
  let lastErr;
  for (const model of MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await call(model, body);
      } catch (e) {
        lastErr = e;
        console.error(e.message);
        if ([429, 500, 503].includes(e.status) && attempt === 0) { await sleep(800); continue; }
        break;
      }
    }
  }
  throw lastErr;
}

// Checks the current shop's key with one tiny request.
async function ping() {
  try {
    await call(MODELS[0], { contents: [{ role: "user", parts: [{ text: "Reply with OK" }] }] });
  } catch (e) {
    if ([400, 401, 403].includes(e.status)) throw new Error("the key was rejected. Check that you copied the whole key from aistudio.google.com.");
    if (e.status === 429) throw new Error("the key is out of free requests or credit for now.");
    throw new Error("couldn't reach Gemini (" + (e.status || e.message) + ").");
  }
}

module.exports = { generate, ping, MODEL: GEMINI_MODEL };
