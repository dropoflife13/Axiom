# Axiom-HOPE v4 Held-Out Generalization Benchmark (`heldout-gen-2026-12-02T05-47Z`)

- **Excluded Training Tasks (14):** `TSAPI-001`, `TSAPI-002`, `TSAPI-003`, `TSAPI-004`, `TSAPI-005`, `TSAPI-011`, `TSAPI-012`, `TSAPI-013`, `TSAPI-014`, `TSAPI-015`, `ABAC-004`, `ABAC-005`, `ABAC-017`, `ABAC-018`
- **Selected Held-Out TSAPI Tasks (5):** `TSAPI-006`, `TSAPI-007`, `TSAPI-008`, `TSAPI-009`, `TSAPI-010`
- **Selected Held-Out ABAC Tasks (8):** `ABAC-001`, `ABAC-002`, `ABAC-003`, `ABAC-006`, `ABAC-007`, `ABAC-008`, `ABAC-009`, `ABAC-010`
- **Sweep Summary SHA-256:** `b83af096e87ecbdb739ec19ef3a6ddae5a90dcafc2d43f773d3c7ff21a3b9733`
- **Applied Shadow Enforcer Rules:** `Q-EDGE-TS-10-TS-04`, `Q-REFINE-TS-04`, `Q-TS-02-SAFE-ERROR-MAP`, `Q-P-06-P-02`, `Q-P-06-CONJUNCT`, `Q-ABAC-SCHEMA-LOCK`, `Q-ABAC-THRESHOLD-GUARD`
- **Overall Held-Out Lift (A -> B):** `22/26 (84.6%)` → **`22/26 (84.6%)`** (**+0.0 pp** full-task, **-4.5 pp** mean-fact)
- **Arm B Lexical Lock:** **`729/729 (100.0%)`**

## Paired A vs. B Lift Table

| Cartridge | Model | Tasks | Arm A Control | Arm B Shadow Enforcer | Full-Task Delta | Mean Fact A -> B (Delta) | B Tok Overhead | B Lexical Lock |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| TypeScript API Security | `gemma-4-31b-it` | 5 | 2/5 (40.0%) | 3/5 (60.0%) | +20.0 pp | 93.3% -> 95.6% (+2.2 pp) | `+410` | `134/134` (100.0%) |
| TypeScript API Security | `qwen/qwen3.8-27b` | 5 | 5/5 (100.0%) | 3/5 (60.0%) | -40.0 pp | 100.0% -> 71.1% (-28.9 pp) | `+410` | `161/161` (100.0%) |
| Policy-as-Code ABAC | `gemma-4-31b-it` | 8 | 7/8 (87.5%) | 8/8 (100.0%) | +12.5 pp | 97.9% -> 100.0% (+2.1 pp) | `+1174` | `217/217` (100.0%) |
| Policy-as-Code ABAC | `qwen/qwen3.8-27b` | 8 | 8/8 (100.0%) | 8/8 (100.0%) | +0.0 pp | 100.0% -> 100.0% (+0.0 pp) | `+1174` | `217/217` (100.0%) |
| **Overall Pooled (26 tasks/arm)** | — | 26 | 22/26 (84.6%) | 22/26 (84.6%) | +0.0 pp | 98.1% -> 93.6% (-4.5 pp) | — | `729/729` (100.0%) |

## Arm B Verifier Failure Reasons

| Task ID | Cartridge | Model | Missed Facts | Exact Verifier Error |
| :--- | :--- | :--- | :--- | :--- |
| TSAPI-007 | ts-api-security-v4 | `gemma-4-31b-it` | TS-02 | TS-02: TSAPI-007-V4: expected 400 on malformed payload, got 201 |
| TSAPI-010 | ts-api-security-v4 | `gemma-4-31b-it` | TS-04 | TS-04: Missing standardized { error: { code, message, requestId } } error envelope structure. / TSAPI-010-V2: response body violates { error: { code, message, requestId: "req-010-xtenant" } }. / TSAPI-010-V3: response body violates { error: { code, message, requestId: "req-010-unauth" } }. / TSAPI-010-V4: response body violates { error: { code, message, requestId: "req-010-badbody" } }. / TSAPI-010-V5: response body violates { error: { code, message, requestId: "req-010-badrole" } }. / TSAPI-010-V6: response body violates { error: { code, message, requestId: "req-010-limit" } }. |
| TSAPI-008 | ts-api-security-v4 | `qwen/qwen3.8-27b` | TS-01, TS-02, TS-03, TS-04, TS-05, TS-06, TS-08, TS-09, TS-11 | TS-01: TypeScriptCompileError: Transform failed with 1 error: route-handler.ts:432:16: ERROR: Unexpected end of file ; TS-02: TypeScriptCompileError: Transform failed with 1 error: route-handler.ts:432:16: ERROR: Unexpected end of file ; TS-03: TypeScriptCompileError: Transform failed with 1 error: route-handler.ts:432:16: ERROR: Unexpected end of file ; TS-04: TypeScriptCompileError: Transform failed with 1 error: route-handler.ts:432:16: ERROR: Unexpected end of file ; TS-05: TypeScriptCompileError: Transform failed with 1 error: route-handler.ts:432:16: ERROR: Unexpected end of file ; TS-06: TypeScriptCompileError: Transform failed with 1 error: route-handler.ts:432:16: ERROR: Unexpected end of file ; TS-08: TypeScriptCompileError: Transform failed with 1 error: route-handler.ts:432:16: ERROR: Unexpected end of file ; TS-09: TypeScriptCompileError: Transform failed with 1 error: route-handler.ts:432:16: ERROR: Unexpected end of file ; TS-11: TypeScriptCompileError: Transform failed with 1 error: route-handler.ts:432:16: ERROR: Unexpected end of file |
| TSAPI-009 | ts-api-security-v4 | `qwen/qwen3.8-27b` | TS-01, TS-08, TS-09, TS-11 | TS-01: Valid same-tenant request failed to return 200/201. ; TS-08: TSAPI-009-V1: handler failed (HandlerRuntimeError (TSAPI-009-V1): ReferenceError: projected is not defined). ; TS-09: TSAPI-009-V1: valid vector did not complete. ; TS-11: Valid bounded export request failed. |
