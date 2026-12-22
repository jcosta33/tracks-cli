---
name: port-command
description: Use when bringing a delivery script from Sourdaw into Tracks, or judging whether a Tracks command can replace one.
---

# Port a command

The aim is to keep the protection a script gives, not its code.

1. Find the script in the command map in `docs/adapters.md`. Read the script, its tests and any open Sourdaw issue or pull request that changes it. Port the behaviour Sourdaw is moving to, not one it is dropping. Read Sourdaw only. Changing it is separate work.
2. List what the script guarantees: what it refuses, what it writes and in which order, and what happens when it stops halfway. A guard that prevents a real accident is a requirement. A guard against a past mistake in the script itself usually is not.
3. Sort each guarantee.
   - True for any repository: a rule in `src/commands`.
   - A fact about a service: a port method, implemented in the adapter.
   - A habit of one project: a policy setting with a neutral default, parsed strictly in `src/platform/config.ts`.
4. Extend an existing command before adding one. A new command needs its own reason to exist.
5. Write the interrupted cases first. For each write, decide what a repeat does when the write happened, did not happen, or nobody knows. Two agents running the command at once must never both succeed at something only one may hold.
6. Test through the simulated service. Cover every refusal, each write failing, and another actor changing things between two calls. Then break each guard by hand and check that a test fails.
7. Update together: the matching guide in `docs/`, the command table in `README.md` when a command is new, the bundled skill in `src/skill.ts` when agents use the command, and the command map in `docs/adapters.md`. Mark the row Ported only when nothing from step 2 is missing. Otherwise write what is missing.

Finish with the checks in `AGENTS.md`, including the standalone binary. Say plainly if nothing ran against the live service.
