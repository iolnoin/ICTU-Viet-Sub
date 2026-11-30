---
name: multi-agent-orchestration-workflow
description: >-
  Structured 4-phase multi-agent engineering workflow (Architect, Parallel Orchestrator,
  Handoff Integration, and QA & Security Auditor). Use when building multi-module
  applications or browser extensions that benefit from contract-first parallel execution
  and rigorous P0/P1/P2 auditing.
---

# Multi-Agent Engineering Orchestration Workflow

Use this 4-phase workflow to build complex multi-module systems cleanly without merge conflicts or integration drift.

## Phase 1: Architect (Contract-First Scaffolding)
1. Analyze core technical risks and architecture trade-offs before writing business logic.
2. Scaffold the directory structure and create a single immutable **Shared Contracts** module (types/JSDoc, message schemas, error codes, default settings, storage helpers).
3. Define strict disjoint file ownership for every downstream subagent.

## Phase 2: Parallel Orchestration (Disjoint File Scopes)
1. Dispatch specialist subagents in parallel (e.g., DOM/Client, Backend/Service, UI/UX).
2. Enforce strict ownership boundaries: no two parallel subagents may edit the same file.
3. Require each subagent to import/consume only the agreed Shared Contracts and run local syntax/unit checks before reporting back.

## Phase 3: Handoff & Integration
1. Audit all integration touchpoints between modules (manifest/entry points, message types, payload field names, icon/asset wiring).
2. Wire cross-module connections centrally and verify static syntax across every file.

## Phase 4: QA & Security Audit + Live Verification
1. Run an independent QA & Security review classifying findings into **P0 (Critical)**, **P1 (High)**, and **P2 (Medium)**.
2. Verify external dependencies and third-party HTTP endpoints with **live probes** (do not rely solely on mocked unit tests, as live endpoints can return HTTP 429 or schema changes).
3. Dispatch each P0/P1/P2 finding back to its owning module, apply fixes, and execute an end-to-end automated regression script (`tests/e2e-verification.*`) before final handoff.
