# LangChain/LangGraph Implementation Review

**Scope:** Read-only review of `Retail-Return-Refund-Reverse-Logistic-Chatbot/backend`. No code was changed. The app was not run, and no tests or type checks were executed.

**Framework:** LangChain and LangGraph JavaScript libraries. No vendor agent SDK is used.
- `backend/package.json:13-17`: `@langchain/core ^1.3.4`, `@langchain/langgraph ^1.7.0`, `@langchain/langgraph-checkpoint-postgres ^1.1.2`, `@langchain/google-genai`, `@langchain/mistralai`.
- `backend/package-lock.json:642`: LangGraph resolves to 1.7.3. `node_modules` is not installed, so the runtime version is not confirmed.

**Verdict:** The core LangGraph primitives are used correctly: state, checkpointer, store, `interrupt`, `ToolNode`, streaming and `Command` routing. Much of the agent's behaviour lives in hand-written regexes, prompts and fixed strings. Several framework guarantees are missing or bypassed, including per-agent tool gating, retries, recursion limits, tracing and tests.

## 1. Correctly implemented

| Area | Evidence | Assessment |
|---|---|---|
| Typed graph state | `backend/src/agent/graph.ts:24-39` (`Annotation.Root` with `MessagesAnnotation.spec`), compiled at `graph.ts:815-826` | Correct. Explicit reducers. |
| Explicit topology | `graph.ts:815-826`: `input_guard` → `orchestrator` → subagent → `tools` / `output_guard` → END | Correct. Routing uses `Command({ goto })` (`graph.ts:391`, `:405`, `:542`, `:585`, `:715`). |
| Short-term memory | `backend/src/db.ts:16` (`new PostgresSaver(pool)`), setup at `db.ts:363`, thread per session at `backend/src/routes/chat.ts:33-35` | Correct. Thread ID is `user:session`. |
| Long-term memory | `db.ts:19` (`PostgresStore`), setup at `db.ts:364-366`, namespace at `backend/src/domain.ts:50`, read at `graph.ts:257`, write at `backend/src/agent/tools.ts:1087` | Correct. Namespaced per customer. |
| Human-in-the-loop | `backend/src/agent/tools.ts:728-742` (`interrupt()` before writes), resume at `routes/chat.ts:738-740` (`Command({ resume })`), surfaced at `chat.ts:934-936` | Correct. Code before the interrupt is read-only (`tools.ts:722`), so re-running on resume is safe. |
| Idempotent re-run | `tools.ts:1018-1020` derives the escalation ID from the tool call ID | Correct practice. |
| Tool definitions | `tools.ts:332-367` and others, using `tool()` with Zod schemas | Correct. |
| Tool error handling | `graph.ts:675` (`new ToolNode(tools, { handleToolErrors: true })`) | Correct. |
| Streaming | `routes/chat.ts:916-920` (`streamMode: ["messages", "updates", "custom"]`) | Correct. |
| Per-agent binding | `graph.ts:376-379` (`bindTools` per subagent), lists at `tools.ts:1629-1634` | Partial. See section 2. |
| Model config | `backend/src/llm.ts:10-15`, values from `config.ts:41-52` | Correct. Provider and model come from env. |

## 2. Partially implemented

| Issue | Evidence | Impact | Recommendation |
|---|---|---|---|
| Tool allowlist enforced only at binding time | `graph.ts:675` runs `ToolNode(tools)` with all 14 tools. `tools_router` (`graph.ts:676-716`) does not check the calling agent's list. | High. A tool name the model emits for another agent still runs. | Check the calling agent's allowlist in `tools_router`, or use a per-agent `ToolNode`. |
| Guards fail open | `graph.ts:408-412` (input guard passes on error), `graph.ts:808-812` (output guard passes on error) | High. A guard outage removes both checks. | Fail closed. Return the fallback on error. |
| Test hook in production path | `graph.ts:389` and `:566`, `:747`, `:589`, `:610` use `Array.isArray(model.queue)` to detect a scripted model | High. Any model object with a `queue` property turns guards off. | Use an explicit test-only option, not a runtime property check. |
| Gating done by regex after the model call | `graph.ts:565-582` (`BLOCKED_TRANSITION` re-prompt), `:587-604`, `:605-618`, `:619-633`, `:634-649`, `:650-670` | Medium. The second reply can still call `create_return_request`, and the tool call is still sent to `tools` (`graph.ts:584`). Brittle and duplicates logic. | Move gating into conditional edges or into the tool itself, which can refuse the write. |
| Per-process state outside the graph | `backend/src/agent/tools.ts:205` (`recentDefectSummaries` `Map`), used at `tools.ts:247`, `:271`, `:946`, `:1149` | High. Lost on restart and not shared between instances. It bypasses LangGraph's checkpointer. | Store the summary in graph state or the store. |
| Retry outside the framework | `routes/chat.ts:901-1061` (manual loop with backoff, `runInput` logic at `:905-913`) | Low. Works, but duplicates what node retry policies provide. | Use LangGraph retry policies where possible. |
| Token trimming counts messages | `graph.ts:234-238`: `trimMessages({ maxTokens: env.CHAT_HISTORY_MESSAGES, tokenCounter: (msgs) => msgs.length, ... })` | Medium. The name says tokens, but the code counts messages. Long tool payloads are not limited. | Use a real token counter, or rename the setting. |
| No explicit recursion limit | No `recursionLimit` in `backend/src`. Only a comment at `config.ts:54` assumes the default of 25. | Low. The default protects the app, but the limit is implicit. | Set `recursionLimit` explicitly in the `graph.stream` config in `chat.ts`. |
| Subagents are plain model calls, not subgraphs | `graph.ts:545-673` (`makeSubagent` calls `llm.invoke` directly) | Low. All agents share one state, so context is not isolated per agent. | Acceptable for this size. Consider subgraphs if agents grow. |
| Non-null assertion on `bindTools` | `graph.ts:376-379` (`model.bindTools!`) | Low. A provider without `bindTools` fails at runtime, not at startup. | Check support at startup. |

## 3. Missing

| Capability | Evidence | Impact | Recommendation |
|---|---|---|---|
| Checkpoint retention | Checkpoints are deleted only with a session (`routes/chat.ts:696`). No TTL or pruning found. | Medium. The database grows without limit. | Add a retention job for old threads. |
| Tracing and observability | No `LANGSMITH` or tracing config found (search returned no matches). Logging is `console` only (`chat.ts:844-850`). | Medium. Hard to debug agent runs or measure quality. | Enable LangSmith or OpenTelemetry tracing. |
| Automated tests | No `*.test.*` or `*.spec.*` files in the repo. | High. Agent behaviour cannot be regression-tested. | Add tests with a scripted model, using an explicit test hook instead of `queue`. |
| Evaluation of agent behaviour | None found | Medium. Guardrail and routing quality are unmeasured. | Add an eval set for routing and guard decisions. |

## 4. Hardcoded elements

### 4.1 Prompts and policy text
- Scope string: `backend/src/agent/prompts.ts:5-6`.
- Persona, security rules and policy text: `prompts.ts:63-82`.
- Per-agent prompts: policy `:84-88`, orders `:90-100`, returns `:102-157`, general `:159-164`.
- Input guard: `prompts.ts:168-187`. Output guard: `prompts.ts:195-210`. Intent router: `prompts.ts:230-238`.
- Exact phrasing the model must use: `prompts.ts:113` and `:145` ("Please upload three separate photos:"), repeated at `graph.ts:577` and `:602`.

### 4.2 Routing and guard rules
- Injection regex: `graph.ts:91-100`. Fabricated-policy regex: `graph.ts:103-114`.
- Off-topic regex: `graph.ts:117-120`. Fast allow list: `graph.ts:121-131`.
- Deterministic router: `graph.ts:186-231`. Continue-flow phrase match: `graph.ts:210`.
- "Yes" alignment with policy fallback: `graph.ts:456-465`.
- Output canned replies: `graph.ts:759-760`, `:775-778`, `:601-603`, `:615-617`, `:630-632`, `:646-648`.
- Risky-claim regex: `graph.ts:753-757`. Fast-pass rule: `graph.ts:786-792`.

### 4.3 Domain and business rules
- Allowed reasons per category: `backend/src/domain.ts:10-17`.
- Closed status list: `domain.ts:27`. Inconsistent with the lists in `tools.ts:1463` and `:1526`. For example, `RESTOCKED` appears in `domain.ts:27` but not in those SQL lists, and `REPLACED` appears in the SQL lists but not in `domain.ts:27`.
- Risk and value thresholds: `domain.ts:30-35` (70, 40, 1500, 2500, 10000, 0.5).
- Status strings: `domain.ts:37-42`. Memory limit: `domain.ts:51` (20). List limits: `domain.ts:54`.
- Warranty: categories regex and 365 days at `tools.ts:145-146`, text at `:154`.
- Recommended action: 30-day rule and 2-hour SLA text at `tools.ts:976-985`.
- SLA text: `tools.ts:1043` and `:1055`.
- Pickup defaults: `tools.ts:1481` ("Registered Customer Address"), `:1496-1497` (next day, "Morning (9 AM - 12 PM)"). Also `graph.ts:847`.
- Instant credit labels: `tools.ts:1362-1363`. Trending limit: `tools.ts:1445` (max 6, default 3).

### 4.4 Thresholds and timeouts
- Product match threshold: `chat.ts:454` (`sim < 0.45`), hardcoded, not in config.
- CLIP thresholds: `fraud.ts:422` (0.62 and 0.48) duplicate `config.ts:85-86`. The env values are not used there.
- Semantic cache: `semantic_cache.ts:25-26` (0.92 and 24) appear unused. The code reads `env` at `semantic_cache.ts:95` and `:106`. Verify and remove.
- Timeouts: chat run 90 seconds (`chat.ts:915`), Sightengine 12 seconds (`fraud.ts:195`, `:206`), vision 12 seconds (`fraud.ts:155`), Gemini vision 5 seconds (`chat.ts:499`), retry backoff (`chat.ts:1056`).

### 4.5 Model settings
- Default model `gemini-2.5-flash`: `fraud.ts:132` and `:475`. Vision temperature 0: `fraud.ts:134`, `chat.ts:473`.
- Agent temperature from env (default 0.2): `config.ts:51`, `llm.ts:11`.
- Embedding model default `text-embedding-004`: `config.ts:44`.
- Guard model falls back to the main model: `backend/src/index.ts:15`.
- Only two providers are allowed: `config.ts:41` (`gemini`, `mistral`).

### 4.6 Config defaults
- `config.ts:20` (PG_SSL verify), `:37` (session 8 hours), `:38-39` (login limit), `:55` (history 30, minimum 26), `:56` (input 1500 characters), `:57` (15 messages per minute), `:58-59` (concurrency), `:64-66` (semantic cache).

### 4.7 Workflows and tool selection
- Fixed topology: `graph.ts:815-826`. Subagent names: `graph.ts:73-78`.
- Per-agent tool lists: `tools.ts:1629-1634`.
- Fixed starter questions: `routes/chat.ts:545-551`. Keyword classifier: `chat.ts:553-562`.

### 4.8 Limitations
- Only Gemini and Mistral are supported (`config.ts:41`).
- Upload cleanup runs on a fixed 24-hour TTL (`chat.ts:221`).
- Photo checks use a fixed size limit of 5 MB (`chat.ts:220`).
- The rate limiter is per process (`backend/src/http.ts:82-91`).

## 5. Priority issues

| Priority | Issue | Location | Recommendation |
|---|---|---|---|
| High | Tool allowlist not enforced at execution | `graph.ts:675-716` | Check each call against the calling agent's tools |
| High | Guards fail open and a test hook disables them | `graph.ts:389`, `:408-412`, `:566`, `:808-812` | Fail closed. Use an explicit test flag |
| High | Evidence state held in a module `Map` | `tools.ts:205` | Move into graph state or the store |
| High | No tests | Repo-wide | Add scripted-model tests |
| Medium | Gating after the model call by regex | `graph.ts:565-670` | Gate in edges or in tools |
| Medium | Inconsistent closed-status lists | `domain.ts:27`, `tools.ts:1463`, `:1526` | Use one shared list |
| Medium | `list_my_orders` always returns 20 rows | `tools.ts:335` (`Math.max` where `Math.min` looks intended) | Fix the bound and add a test |
| Medium | Token budget counts messages | `graph.ts:234-238` | Use a token counter |
| Medium | No checkpoint retention or tracing | `db.ts:16`, `routes/chat.ts:696` | Add a retention job and tracing |
| Low | Dead threshold constants | `semantic_cache.ts:25-26` | Remove |
| Low | Hardcoded CLIP and product thresholds | `fraud.ts:422`, `chat.ts:454` | Read from config |
| Low | Implicit recursion limit | `config.ts:54` (comment) | Set `recursionLimit` explicitly |

## 6. Limits of this review
- No runtime checks. Version resolution and behaviour come from reading the code and the lockfile.
- `getStore()` (`tools.ts:1079`, `:1101`) works only inside a LangGraph run. The tools were not run outside a graph.
- Frontend behaviour was not reviewed.
