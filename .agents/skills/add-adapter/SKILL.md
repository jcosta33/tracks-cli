---
name: add-adapter
description: Use when adding a host or issue tracker to Tracks, or changing what a port asks of its adapters.
---

# Add or extend an adapter

A port in `src/ports` says what commands need in Tracks' own words. An adapter in `src/adapters/<service>` makes one service answer.

## A new service

1. Read the port and the GitHub adapter. Check in the service's documentation that it can meet every promise in the port's comments, such as a complete history or refusing a status write when the state has moved. If it cannot, stop and say which promise fails. Do not weaken the port to fit.
2. Add the provider name and its settings to `src/platform/config.ts`. Unknown keys and impossible combinations are refused.
3. Implement the port in its own folder. Validate every field you read. Follow pagination to the end or refuse. Keep tokens out of errors.
4. Choose the adapter in `src/adapters/index.ts`. This is the only place that maps a provider name to code.
5. Test with an in-memory version of the service that receives the same requests the adapter sends. Run the existing command tests' scenarios against it. The commands must not change.

## A new port method

Add one only when a command needs it now. Name it for what the command wants, not for the service's endpoint. Write in a comment what the adapter must guarantee, because the next adapter's author has only that. Implement it in every adapter in the same change.

If a command needs to know which service it is talking to, the port is missing something. Fix the port.

Finish with the checks in `AGENTS.md`, and update the seams table in `docs/adapters.md`.
