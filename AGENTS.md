# Working on Tracks

Keep the standalone CLI and its bundled skill independent of installed coordination tools. Preserve committed policy as the trust root and leave unrelated work intact. Use disposable Git repositories and simulated hosting for verification. Run `npm run check`, `npm test` and `npm run build` for changes; exercise the standalone binary for CLI changes. Do not publish without authorization.

## Architecture

Tracks serves any repository. Workflow rules live in commands, services sit behind ports, and one project's habits live in that project's `lanes.toml`.

| Folder | Holds | May import |
| --- | --- | --- |
| `src/runtime.ts` | Errors, options, cancellation | nothing |
| `src/ports` | The types a service adapter implements | runtime, ports |
| `src/platform` | Git, stored state, policy parsing | runtime, ports, platform |
| `src/adapters` | One folder per service | runtime, ports, platform, adapters |
| `src/commands` | Every workflow rule | runtime, ports, platform, commands |
| `src/core.ts` | Wires adapters into commands | everything |
| `src/tui` | The live screen: keys, layout, refreshing | core, runtime, tui |
| `src/cli.ts` | Arguments and output | core, runtime, tui |

`src/commands/bootstrap.ts` may also import `src/skill.ts`, the skill text that `tracks init` installs.

`test/architecture.test.ts` enforces this table. It also refuses packages, network or process access outside their layer, a provider check in a command, and Sourdaw's name anywhere in `src`. When it fails, move the code to the right layer. Change the test only together with this table, for a reason written in the commit.

- A command asks a port for what it needs. It never asks which service is behind it.
- An adapter translates and refuses partial or malformed data. It makes no workflow decision.
- A status, claim, review or merge write is confirmed by reading it back. An unclear outcome is reported as unknown with the command that recovers it, never as success or failure.
- A project's difference becomes a policy setting whose default suits a repository that has never heard of that project.

[Adapters and the Sourdaw port](docs/adapters.md) lists the seams, the known gaps and what is ported.

## Repo skills

- [`port-command`](.agents/skills/port-command/SKILL.md): bring a Sourdaw script into Tracks.
- [`add-adapter`](.agents/skills/add-adapter/SKILL.md): support another service, or extend a port.
