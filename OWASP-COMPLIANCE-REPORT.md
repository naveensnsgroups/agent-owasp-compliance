# OWASP Review: Retail Returns Chatbot

**Scope:** Static review of the backend agent (`Retail-Return-Refund-Reverse-Logistic-Chatbot/backend/src/agent/`), chat and auth routes, fraud and evidence pipeline, CLIP sidecar, and the frontend output path.
**Method:** Code reading and search only. No tests, app runs, or dependency audits.
**Changes:** None to application code. This report is the only added file.

## Table 1: OWASP Top 10 for Agentic Applications (ASI)

| Risk | Status | Findings | Additional details |
|---|---|---|---|
| ASI01 Agent Goal Hijack | Partial | Input guard fails open on any error (`backend/src/agent/graph.ts:408-411`). Output guard also passes on error (`graph.ts:808-812`). A test hook in production code disables guards: `isScripted` is `Array.isArray(model.queue)` (`graph.ts:389`, `:566`). | Deterministic regex block for injection phrases at `graph.ts:91-100`. Fix: fail closed on both guards; use an explicit test-only flag. |
| ASI02 Tool Misuse and Exploitation | Fail | Model-chosen evidence paths and URLs reach `fs.readFile` (`backend/src/fraud.ts:417`, `:103`) and the CLIP sidecar (`backend/clip_service.py:22-27`), which fetches any http(s) URL. Schema allows any string (`backend/src/agent/tools.ts:1217-1219`). `ToolNode` runs all 14 tools regardless of subagent (`graph.ts:675`). | Customer can type the `[Evidence photos:` marker; `routes/chat.ts:212-217` does not block it. Fix: opaque upload IDs in state; enforce a per-agent tool allowlist in `tools_router`. |
| ASI03 Identity and Privilege Abuse | Partial | Customer ID comes from server config, not the model (`tools.ts:32-36`, `routes/chat.ts:33-35`). Role-scoped cookies and bcrypt are in place (`src/http.ts:71-80`, `routes/auth.ts:38`). Plaintext passwords are committed in `backend/customer_passwords_static.csv` (lines 2-5 and more). | Fix: delete the CSV from history, rotate those passwords, and seed demo accounts without committed values. Do not repeat the values in reports. |
| ASI04 Agentic Supply Chain | Fail | Python sidecar has no requirements file, and its model is unpinned (`clip_service.py:10`, `:14`). Sidecar is spawned as `python` from PATH (`src/productMatchService.ts:13`). npm uses caret ranges (`backend/package.json:13-36`). | Lockfiles exist. No SBOM. Dependency audit not run. Fix: pinned `requirements.txt` with hashes, pinned model revision, absolute interpreter path, `npm audit` in CI. |
| ASI05 Unexpected Code Execution | Pass | No `eval` or `exec` on model output. The only `eval` match is `model.eval()` in `clip_service.py:16`. Sidecar spawns with a fixed argument array and no shell (`productMatchService.ts:13-15`). | Sandboxing of the Python sidecar (non-root, no network) is not documented. |
| ASI06 Memory and Context Poisoning | Fail | Semantic cache is shared across customers and keyed by question text only (`backend/src/semantic_cache.ts:32-34`, `:155-162`). A cache hit skips both guards (`routes/chat.ts:771-800`). Stored reply is model output (`routes/chat.ts:1066-1067`). `save_memory` writes model-chosen text with no source or expiry (`tools.ts:1076-1096`). | Fix: store only tool-grounded policy answers; run the output guard before storing and on hits; key entries by tenant; require a source turn and expiry for memories. |
| ASI07 Insecure Inter-Agent Communication | Pass | The four subagents are nodes in one LangGraph and pass state internally. No messages travel between separate agents or services. | Counted as Pass on the three-status scale. Earlier audit recorded N/A. Revisit if agents are split into services. |
| ASI08 Cascading Failures | Partial | Eligibility, caps and duplicate checks are deterministic code (`tools.ts:39-135`, `:718-726`). Rate limits are in memory per process (`src/http.ts:82-91`). No circuit breaker between tool calls or model retries. | Fail-open guards (see ASI01) let failures propagate. Fix: fail closed; move rate limits to shared storage. |
| ASI09 Human-Agent Trust Exploitation | Partial | `create_return_request` uses `interrupt()` for confirmation (`tools.ts:728-742`). Cancel, update and reschedule run without confirmation (`tools.ts:1225-1254`, `:1450-1511`, `:1513-1627`). Cancel with no `case_id` picks the latest open case. | Fix: wrap those three tools in `interrupt()` with an app-generated summary; require an explicit `case_id` for cancel. |
| ASI10 Rogue Agents | Fail | Logging is `console.log`/`console.warn` only (`routes/chat.ts:844-850`). No per-tool-call audit records, no kill switch, no credential revocation. | Fix: append-only, hash-chained JSONL audit per tool call, stored outside agent-writable paths; kill-switch flag checked each turn; session-version revocation. |

## Table 2: OWASP Top 10 for LLM Applications 2025

| Risk | Status | Findings | Additional details |
|---|---|---|---|
| LLM01 Prompt Injection | Fail | Deterministic regex block (`graph.ts:91-100`), then an LLM input guard that fails open (`graph.ts:408-411`). Semantic cache hit bypasses both guards (`routes/chat.ts:771-800`). Model-written file paths reach disk reads and fetches (`fraud.ts:417`, `tools.ts:1217-1219`). | Injected instructions can reach tools and file access. Fix: fail closed on guards; run guards before any cache lookup; bind evidence to server-side IDs. |
| LLM02 Sensitive Information Disclosure | Fail | Plaintext passwords committed in `backend/customer_passwords_static.csv`. Customer profile, including email, is loaded (`routes/chat.ts:38-39`) and placed in the system prompt sent to the external model (`backend/src/agent/prompts.ts:58-59`). | Logs are masked with `redactPii` (`backend/src/pii.ts`) in the cache and most error logs. Thread IDs (`customer_id:session`) are logged unmasked (`graph.ts:392`, `:406`). Fix: remove the CSV; send only needed profile fields to the model. |
| LLM03 Supply Chain | Fail | Same as ASI04: unpinned Python dependencies and model, PATH-resolved interpreter, caret ranges in `backend/package.json`. External model providers are set by environment variables (`backend/src/llm.ts`). | Fix: pinned requirements with hashes; `npm audit`; pinned model revisions; document provider data-processing terms. |
| LLM04 Data and Model Poisoning | Partial | Model-written memories persist (`tools.ts:1076-1096`). Semantic cache stores model output for other customers (`semantic_cache.ts:155-172`). Policy rules come from a database table, which limits model influence. | Fix: source-checked memories with expiry; tool-grounded cache entries only. |
| LLM05 Improper Output Handling | Fail | Model output drives file reads (`fraud.ts:417`), network fetches (`fraud.ts:195`, `:203`; `queue.ts:148`), and the CLIP sidecar. No HTML injection sink found in the frontend (`dangerouslySetInnerHTML` absent). SQL is parameterized. | Frontend rendering path not fully traced. Fix: validate model-supplied arguments against server-side records before any I/O. |
| LLM06 Excessive Agency | Fail | 14 tools available across subagents (`tools.ts:1629-1634`). Cancel, update and reschedule run without human confirmation. Tool allowlist enforced only at binding time, not at execution (`graph.ts:675`). | Overlaps ASI02 and ASI09. Fix: per-agent execution allowlist; confirmation for state changes; least-privilege database role for the chat path (not verified). |
| LLM07 System Prompt Leakage | Partial | Deterministic block on "reveal your system prompt" (`graph.ts:92`). Output guard checks for internal details (`prompts.ts:203`), but it is itself an LLM call and fails open (`graph.ts:808-812`). | Prompts contain security rules and internal names (`prompts.ts:72-77`). Assume they can leak; keep secrets out of prompts. Fix: fail closed on output guard. |
| LLM08 Vector and Embedding Weaknesses | Partial | Semantic cache uses pgvector with a 0.92 threshold and no tenant filter (`semantic_cache.ts:25`, `:128-136`). Cache scope is policy questions only (`routes/chat.ts:199-209`). | Cross-customer cache is the main risk. Fix: tenant namespaces; keep policy-only scope; tie entries to tool output. |
| LLM09 Misinformation | Partial | Output guard checks ungrounded IDs and claims (`graph.ts:754-793`), using tool results as the grounding source. Output guard fails open (`graph.ts:808-812`). Fast-pass accepts a draft when all cited IDs appear in tool output (`graph.ts:786-792`). | Fix: fail closed; require policy claims to match tool output. |
| LLM10 Unbounded Consumption | Partial | Input capped at 1500 characters (`config.ts:56`). Chat rate limit 15/min per user and 30/min per IP (`routes/chat.ts:727-732`). Queue limits (`config.ts:58-59`). Per-request timeout 90 seconds (`routes/chat.ts:915`). Recursion limit not set in code (comment only at `config.ts:54`). | Rate limits are per process (`src/http.ts:82-91`). External API calls per photo check have no budget (`fraud.ts:176-207`). Fix: explicit recursion limit; shared quotas; spend caps on Gemini, Mistral and Sightengine. |

## Summary
- **Agentic (ASI):** 2 Pass, 4 Partial, 4 Fail. ASI07 counts as Pass on this scale.
- **LLM Top 10:** 0 Pass, 4 Partial, 6 Fail.

## Code Review Findings

Read-only review of the agent, routes, auth, fraud pipeline, CLIP sidecar and semantic cache. Verdict: not ready to merge. The reviewer returned 10 findings; lower-ranked items are listed under Notes.

| # | Severity | Location | Problem | Suggested fix |
|---|---|---|---|---|
| CR1 | Critical | `backend/src/fraud.ts:103`, `:197`, `:417` | Reads any path the model or customer supplies and sends the contents to Gemini or Sightengine. | Accept only upload IDs issued by `/api/chat/upload`, looked up server-side. |
| CR2 | High | `backend/clip_service.py:22-27` | Fetches any http(s) URL and opens any local path. Enables SSRF and file reads. | Allow only the uploads directory and the catalog host. Block private and link-local addresses. Return generic errors. |
| CR3 | High | `backend/src/agent/tools.ts:720` | Damage refunds are created without checking that the three photos passed. The only gate is an advisory re-prompt (`graph.ts:566-582`). | Enforce a stored successful evidence check in the tool. Drop tool calls that fail the gate. |
| CR4 | High | `backend/src/agent/graph.ts:423` | Customer-typed `[Evidence photos:` text sets `evidenceUploaded` and skips the input guard. | Set evidence only from server-side upload records. Reject client-typed markers. |
| CR5 | High | `backend/src/agent/tools.ts:1226` | Cancel changes case status with no `interrupt()` confirmation. | Wrap cancel in `interrupt()`, as `createReturnRequest` does. |
| CR6 | High | `backend/src/fraud.ts:568` | If the CLIP defect check throws, the pipeline returns APPROVED. Missing keys also pass. | Fail closed to manual review on every fallback. |
| CR7 | High | `backend/src/agent/graph.ts:408-412`, `:808-812` | Input and output guards fail open on error. | Fail closed on input. Replace the output draft with the fallback on error. |
| CR8 | Medium | `backend/src/agent/tools.ts:1513`, `:1450` | Update and reschedule run without confirmation. Reschedule reports success even when no pickup task exists. | Add confirmation. Validate the address. Return an error when no task exists. |
| CR9 | Medium | `backend/src/agent/tools.ts:1578-1608` | Update writes are not in a transaction, and insert errors are swallowed. A failed write still returns `updated: true`. | Use one transaction. Remove the silent catches. |
| CR10 | Medium | `backend/src/routes/auth.ts:81`, `:120-131` | Login limits are keyed on email, not IP. Logout does not revoke JWTs. | Rate-limit by IP and email. Add token-version checks. |

**Notes (not in the top 10):**
- `backend/src/agent/tools.ts:335`: `Math.max` used where `Math.min` appears intended for the order limit.
- `backend/src/agent/tools.ts:1603`: placeholder pickup address `Registered Customer Address`.
- `backend/src/agent/tools.ts:1020-1034`: escalation paths to review.
- `backend/src/http.ts:27-40`: no logout token revocation.
- The backend has no test files.

**Not checked by the reviewer:** `tools.ts` lines 370–676 and 1256–1440, and the full text of `prompts.ts`.

**Verification note:** CR1, CR2, CR4 and CR5 match what I read directly in this session. The rest are from the reviewer's reading and were not re-verified.

## Not Verified
- No runtime tests, app runs, dependency audits, or full frontend review.
- Line numbers reflect the files as read in this session.
