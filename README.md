# BOOKWISE AI

An independent, conversational book discovery and reading-planning assistant built with Agentplace, GPT-6 Luna, TypeScript and the public Apple Books / iTunes Search API.

**[Try the live application](https://rrtdywcgsrgh.run.agentplace.io/)**

## Features

- Live ebook and audiobook search, cover images and exact marketplace links
- Interactive comparisons with verified listed prices
- Budget-constrained reading lists and item replacement
- AI-assisted reading journeys
- Responsive adaptive interfaces

## Engineering

The agent separates natural-language intent from deterministic application logic. The API integration normalizes source data, validates URLs and prices, deduplicates requests and handles timeouts and rate limits. Budget arithmetic uses integer minor units; missing prices never count as free. Product identity is the exact format and ID pair.

## Verification

The supplied project handoff reports 22 passing BOOKWISE server tests, 502 passing client tests, scoped type checks and a successful Agentplace build. Live comparison, budget replacement and journey workflows were exercised in Preview. Full package checks timed out; a broader server shard also reported an unrelated platform test mismatch. These are reported results, not a fresh independent test run.

## Source and scope

This is a portfolio project developed for the Agentplace Full-Stack Engineer assessment. The published agent runs on Agentplace; its underlying platform framework is not represented as independently authored or redistributable. BOOKWISE is not affiliated with Apple.

The repository is being populated with the project-specific code and documentation.
