# Code Review: Returns & Refunds Chatbot Agent

**Scope:** `Retail-Return-Refund-Reverse-Logistic-Chatbot/backend/src/agent/`, `routes/chat.ts`, `fraud.ts`, `semantic_cache.ts`, `notify.ts`, `http.ts`
**Method:** Static reading only. No code was changed, executed, or tested. Line numbers come from the initial read and should be re-checked against the current code before fixing.

## Findings (highest priority first)

1. **Arbitrary file read (`backend/src/fraud.ts:99-110, 410-417`)**
   Model-supplied image paths go straight to `fs.readFile`. Fix: use upload IDs mapped server-side, and reject any path outside `uploads/`. Stop returning absolute paths to the browser (`routes/chat.ts:336-347`).

2. **Shared semantic cache can return personal data (`routes/chat.ts:771-799, 852, 1066-1068`)**
   `get_return_policy` is cacheable, and its result includes `matching_customer_orders`. A policy answer naming one customer's orders can be stored and served to another customer. Fix: strip personal fields before caching, or stop caching that tool's output.

3. **Damage-claim evidence gate is prompt-only (`backend/src/agent/tools.ts:718-727`, `graph.ts:567-586`)**
   `create_return_request` does not check evidence, and a tool call still runs after the guard's re-prompt (`graph.ts:584-586`). Fix: enforce the rule inside the tool.

4. **Input guard fast-path skips the LLM check (`backend/src/agent/graph.ts:116-131`)**
   Any message of 400 characters or fewer containing a domain word bypasses the LLM guard. Fix: remove the shortcut or require more before allowing it.

5. **Guards fail open (`graph.ts:408-412, 808-812`)**
   An error in either guard lets the message or draft through. Fix: fail closed at least on the output guard.

6. **Test hook in production code (`graph.ts:389, 566, 589, 607`)**
   `(model as any).queue` disables guards. Fix: move test setup out of the runtime path.

7. **Mutating tools run without confirmation (`backend/src/agent/tools.ts:1225-1627, 1013-1072`)**
   Cancel defaults to the latest open case when no ID is given. Reschedule stores any address the model supplies. Fix: reuse the `interrupt()` confirmation that `create_return_request` uses, and require an explicit case ID when several are open.

8. **Credentials committed to git (`backend/customer_passwords_static.csv`)**
   Plaintext passwords are tracked. Fix: rotate the listed passwords and remove the file. History rewrite needs explicit approval.

9. **Full customer profile sent to the model (`routes/chat.ts:38-39`, `backend/src/agent/prompts.ts:59`)**
   Fix: send only name and preferred language.

10. **Minor**
    - `recentDefectSummaries` map is unbounded (`tools.ts:205`).
    - Rate limits are per process (`backend/src/http.ts:82-91`).

## Corrections to the security report

- ASI07 is marked Pass only because there is no separate agent service. Treat it as not applicable, not as a tested control.
- Cache and file-read findings are from reading code. Confirm each with a test.

## Not covered

Runtime behavior, the admin route, the database schema and constraints, the frontend, and dependency vulnerability scanning.
