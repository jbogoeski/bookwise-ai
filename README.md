# BOOKWISE AI

An independent AI book discovery and reading-planning assistant, built with Agentplace, GPT-6 Luna, TypeScript and the public Apple Books / iTunes Search API.

**[Live application](https://rrtdywcgsrgh.run.agentplace.io/)** · **[API client](src/apple-books.ts)** · **[Regression tests](src/apple-books.test.ts)**

## What it does

- Searches ebooks and audiobooks using live Apple data, covers and marketplace links.
- Compares titles and verified listed prices.
- Builds budget-constrained reading lists and replaces selected titles with deterministic recalculation.
- Generates personalized reading journeys.
- Presents results through responsive, adaptive conversational interfaces.

## Architecture

```mermaid
flowchart LR
    A[Reader] --> B[Agentplace / Luna]
    B --> C[Typed tool inputs]
    C --> D[Apple Books integration]
    D --> E[Apple Search / Lookup API]
    D --> F[Filtering and budget engine]
    F --> G[Adaptive results and comparison UI]
    G --> A
```

The LLM interprets intent and explains recommendations; application code validates external data and performs calculations. The integration uses bounded caching, request deduplication, timeouts and retries. Missing prices remain unknown, currencies are checked, and monetary arithmetic uses integer minor units.

## Run the core tests

Node.js 22.6+ is required. No API key or npm dependencies are needed for these tests.

```bash
npm test
```

**Standalone verification:** 13/13 regression tests passed locally against the extracted source, using Node.js 22.16.0. The tests cover normalization, untrusted URLs, unknown prices, currency handling, sorting, budget selection and replacement, price ties, rate limiting and timeouts. They use mocked responses and do not require network access.

## Project scope

This repository contains the BOOKWISE-specific Apple Books integration and its original regression tests, adapted only for a standalone Node test runner. The full hosted agent includes the Agentplace-managed UI, tool registration and runtime. Its platform framework is deliberately excluded from this public repository because the export does not include a framework redistribution license.

The supplied assessment handoff reports 22 BOOKWISE server tests, 502 client tests, scoped type checks and a successful Agentplace build. Live comparison, budget replacement and reading journeys were exercised in Preview. Full package checks timed out, and a broader platform test reported an unrelated resolver mismatch. These platform results are reported by the project handoff, not independently rerun here.

## Data boundaries

Listed prices may change and are not checkout totals. BOOKWISE does not process payments or confirm purchases. The project is not affiliated with Apple.

Built as a full-stack engineering portfolio and technical assessment project.
