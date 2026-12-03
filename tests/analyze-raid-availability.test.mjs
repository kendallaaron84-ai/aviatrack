import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../src/app/api/analyze-raid/route.ts", import.meta.url), "utf8");
const executable = stripTypeScriptTypes(source.replace(/^import .*;\r?$/gm, "").replace(/^export /gm, ""));
function setup({ modelError, commitError, tokenError = false, modelName } = {}) {
  const calls = { model: 0, batch: 0, writes: 0, commits: 0, options: null, request: null };
  const resultItem = { sourceReferenceId: "entry-1", projectId: "project-1", sourceType: "Project Journal", title: "Synthetic risk", description: "Synthetic context", classification: "Risk", importance: "Medium", probability: 2 };
  const snapshot = (docs) => ({ forEach: (fn) => docs.forEach(fn) });
  const db = {
    collection: (name) => ({
      doc: () => name === "admin_settings"
        ? { get: async () => ({ exists: false }) }
        : { id: "synthetic-output" },
    }),
    collectionGroup: (name) => ({
      limit: () => ({ get: async () => snapshot(name === "entries" ? [{ id: "entry-1", ref: { path: "project_journals/project-1/entries/entry-1" }, data: () => ({ text: "Synthetic source" }) }] : []) }),
      where: () => ({ limit: () => ({ get: async () => snapshot([]) }) }),
    }),
    batch: () => {
      calls.batch++;
      return { set: () => calls.writes++, commit: async () => { calls.commits++; if (commitError) throw commitError; } };
    },
  };
  const z = { boolean: () => ({ optional: () => ({}) }), object: () => ({ strict: () => ({ safeParse: (value) => {
    const valid = value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => key === "force" && typeof value[key] === "boolean");
    return valid ? { success: true, data: value } : { success: false, error: { flatten: () => ({ formErrors: ["Invalid request"], fieldErrors: {} }) } };
  } }) }) };
  class GoogleGenAI {
    constructor(options) {
      calls.options = options;
      this.models = { generateContent: async (request) => { calls.request = request; calls.model++; if (modelError) throw modelError; return { text: JSON.stringify({ items: [resultItem] }) }; } };
    }
  }
  const context = vm.createContext({
    GoogleGenAI, z,
    NextResponse: { json: (body, init) => Response.json(body, init) },
    getFirebaseAdmin: () => ({ auth: { verifyIdToken: async () => { if (tokenError) throw new Error("Invalid token"); } }, db }),
    process: { env: { GEMINI_API_KEY: "synthetic-test-key", RAID_ANALYSIS_MODEL: modelName } },
    console: { warn() {}, error() {} },
  });
  vm.runInContext(executable + "\nglobalThis.post = POST;", context);
  return { calls, post: (body = "{}", authenticated = true) => context.post(new Request("https://example.test/api/analyze-raid", { method: "POST", headers: authenticated ? { authorization: "Bearer synthetic-token" } : {}, body })) };
}
for (const [name, modelError, status, code] of [
  ["SDK overload", { status: 503 }, 503, "MODEL_UNAVAILABLE"],
  ["nested overload", { error: { code: 503, status: "UNAVAILABLE" } }, 503, "MODEL_UNAVAILABLE"],
  ["JSON overload message", new Error(JSON.stringify({ error: { code: 503, status: "UNAVAILABLE" } })), 503, "MODEL_UNAVAILABLE"],
  ["rate limit", { status: 429 }, 429, "MODEL_RATE_LIMITED"],
]) {
  test(name + " returns a retryable response before any registry write", async () => {
    const { calls, post } = setup({ modelError });
    const response = await post();
    const body = await response.json();
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Retry-After"), "10");
    assert.equal(body.code, code);
    assert.equal(body.retryable, true);
    assert.equal(calls.batch, 0);
    assert.equal(calls.commits, 0);
    assert.equal(calls.options.httpOptions.retryOptions.attempts, 3);
    assert.deepEqual(Array.from(calls.options.httpOptions.retryOptions.httpStatusCodes), [429, 503]);
  });
}
test("success commits exactly once", async () => {
  const { calls, post } = setup();
  const response = await post();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).processedCount, 1);
  assert.equal(calls.model, 1);
  assert.equal(calls.writes, 1);
  assert.equal(calls.commits, 1);
});
test("authentication and request validation stop generation", async () => {
  for (const [options, body, authenticated, status] of [[{}, "{}", false, 401], [{ tokenError: true }, "{}", true, 401], [{}, "{", true, 400], [{}, '{"unexpected":true}', true, 400]]) {
    const { calls, post } = setup(options);
    assert.equal((await post(body, authenticated)).status, status);
    assert.equal(calls.model, 0);
    assert.equal(calls.commits, 0);
  }
});
test("non-transient model errors preserve the failure path without writes", async () => {
  const { calls, post } = setup({ modelError: { status: 403, message: "Denied" } });
  const response = await post();
  assert.equal(response.status, 500);
  assert.equal((await response.json()).retryable, undefined);
  assert.equal(calls.batch, 0);
});
test("a database failure is not misreported as model overload or replayed", async () => {
  const { calls, post } = setup({ commitError: { status: 503, message: "Database unavailable" } });
  const response = await post();
  assert.equal(response.status, 500);
  assert.equal((await response.json()).retryable, undefined);
  assert.equal(calls.commits, 1);
});

test("uses the supported replacement with the existing JSON contract", async () => {
  const { calls, post } = setup();
  await post();
  assert.equal(calls.request.model, "gemini-3.5-flash-lite");
  assert.equal(calls.request.config.responseMimeType, "application/json");
  assert.equal(calls.request.config.responseSchema.properties.items.type, "ARRAY");
  for (const key of ["temperature", "topP", "topK", "candidateCount"]) {
    assert.equal(calls.request.config[key], undefined);
  }
});
test("model configuration stays server-controlled and trims whitespace", async () => {
  for (const [modelName, expected] of [[" supported-model ", "supported-model"], ["  ", "gemini-3.5-flash-lite"]]) {
    const { calls, post } = setup({ modelName });
    await post();
    assert.equal(calls.request.model, expected);
  }
});
