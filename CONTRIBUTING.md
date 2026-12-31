# Contributing to touched-tests

Thank you for wanting to improve smart test selection.

## Before you start

1. Read [CLA.md](CLA.md). Every pull request must include this sentence in the description:

   > I have read CLA.md and I agree to it.

2. Open an issue first for larger changes so we can align on direction.

## Development setup

```bash
git clone https://github.com/zarzmra/touched-tests.git
cd touched-tests
pnpm install
pnpm test
pnpm lint
```

Use Node.js 20+ and pnpm. Keep changes focused: one concern per pull request.

## Architecture guidelines

- Keep the CLI layer thin. Core logic lives in pure modules under `src/`.
- No secrets, tokens or environment-specific values hardcoded.
- Configuration comes from CLI flags, config files or environment variables with clear defaults.
- Tests must remain deterministic and free of network calls unless explicitly mocked.
- Prefer small, composable functions over large classes.

## Pull request checklist

- [ ] CLA sentence present in the PR body
- [ ] Tests pass (`pnpm test`)
- [ ] Lint passes
- [ ] Documentation updated if behavior changed
- [ ] No secrets or hardcoded credentials introduced

## Code of conduct

See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

Questions? Open a discussion or an issue.
