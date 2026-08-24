# AGENTS.md

## Golden rule

```sh
pnpm run check
```

The check type-checks source, builds the publishable package, runs the complete Vitest suite, and verifies the built exports and bundle patch.

## Ownership

dsh-tool-repair is a DeepSeek Harness `llm/stream` plugin. It repairs finalized tool-call arguments before the agent loop logs or executes them and validates every candidate against the exact schema snapshot sent in that request. DSH remains the tool registry, policy, validation, execution, and session-log authority.

## Safety rules

- Valid calls remain byte-for-byte unchanged.
- Never invent missing required fields, fuzzy-match names, drop unknown fields, or complete truncated strings, JSON, code, commands, or file contents.
- A changed call must satisfy the request schema; ToolRuntime validates it again against the live definition.
- Configured grammar markers that remain ambiguous must fail before the tool body.
- Debug logs contain tool identity, status, rule names, and bounded diagnostics only; never log arguments.

## Conventions

- ESM and strict TypeScript throughout.
- Registrations use `ctx.on()`, `ctx.tools.guard()`, or `ctx.effect()` so HMR disposal removes them.
- Conventional commits: `feat(scope): ...`, `fix(scope): ...`.
- `lib/` is generated and ignored.
