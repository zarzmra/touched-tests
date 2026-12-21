# Contributing to touched-tests

## Requirements

- Node.js 24 or newer
- pnpm 12.30.1 (see `packageManager` in package.json)

## Setup

Fork and clone the repository, then:

```sh
pnpm install --frozen-lockfile
pnpm check
```

## Development commands

- `pnpm build` compiles TypeScript to `dist/`.
- `pnpm test` runs the Vitest suite.
- `pnpm coverage` runs tests with coverage.
- `pnpm lint` and `pnpm format:check` enforce style (2 spaces, semicolons, double quotes).

## Pull requests

Keep changes focused, add tests for behavior changes, and make sure `pnpm check` passes.
Use conventional commit prefixes (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).

## Reporting bugs

Open an issue with the command you ran, expected and actual output, Node.js version,
and operating system. Remove tokens, passwords, and other secrets from logs first.
