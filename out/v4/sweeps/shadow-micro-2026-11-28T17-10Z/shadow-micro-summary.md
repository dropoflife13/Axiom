# Axiom-HOPE v4 Paired A/B Shadow-Rule Micro-Benchmark (`shadow-micro-2026-11-28T17-10Z`)

- **Top Promoted Rules (`selectPromotedSweepRules()`):** `Q-P-12-FRESH`, `Q-EDGE-TS-10-TS-04`, `Q-REFINE-TS-12`
- **Applied Shadow Rules:** `Q-EDGE-TS-10-TS-04`, `Q-REFINE-TS-04`, `Q-ANCHOR-TS-10`, `Q-REFINE-TS-12`, `Q-P-12-FRESH`, `Q-P-06-CONJUNCT`, `Q-P-06-P-02`
- **Targeted Tasks per Arm:** `28` (`20` `ts-api-security-v4` + `8` `policy-abac-v4`)
- **Overall Full-Task Lift (Arm B − Arm A):** `12/28 (42.9%)` → **`19/28 (67.9%)`** (**+25.0 pp**)
- **Overall Mean Fact Lift:** `90.6%` → **`93.6%`** (**+3.0 pp**)
- **Lexical-Lock Preservation:** **`798/798 (100.0%)`**

## Paired A/B Lift Table

| Cartridge / Target Facts | Model | Arm A Control | Arm B Shadow Rules | Pass-Rate Delta | Mean Fact Delta | Token Overhead | Lexical Lock |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| TypeScript API Security (`TS-04, TS-12`) | `gemma-4-31b-it` | 5/10 (50.0%) | **7/10 (70.0%)** | **+20.0 pp** | -4.0 pp | `+765` tok | `290/290` (100.0%) |
| TypeScript API Security (`TS-04, TS-12`) | `qwen/qwen3.8-27b` | 5/10 (50.0%) | **10/10 (100.0%)** | **+50.0 pp** | +12.5 pp | `+705` tok | `290/290` (100.0%) |
| Policy-as-Code ABAC (`P-06, P-12`) | `gemma-4-31b-it` | 1/4 (25.0%) | **1/4 (25.0%)** | **+0.0 pp** | +0.0 pp | `+52` tok | `109/109` (100.0%) |
| Policy-as-Code ABAC (`P-06, P-12`) | `qwen/qwen3.8-27b` | 1/4 (25.0%) | **1/4 (25.0%)** | **+0.0 pp** | +0.0 pp | `+52` tok | `109/109` (100.0%) |
| **Overall Pooled (28 tasks/arm)** | — | 12/28 (42.9%) | **19/28 (67.9%)** | **+25.0 pp** | **+3.0 pp** | — | **`798/798` (100.0%)** |
