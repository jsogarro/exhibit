# Contributing to exhibit

## Development Workflow

1. Use Node 24 (`.nvmrc`) and install dependencies with `npm ci`.
2. Follow test-driven development (red, green, refactor): write a failing test
   first, implement the smallest change that passes, then refactor on green.
   Every production change requires a matching test diff (`npm run check:test-diff`).
3. Run the full local gate before opening a pull request:

```bash
npm run ci
```

## Developer Certificate of Origin (DCO)

By contributing, you certify that you have the right to submit your work under
the project's Apache-2.0 licence. Sign off commits with `git commit -s`:

```text
Signed-off-by: Your Name <you@example.com>
```

## Code Quality Rules

- Keep `core/domain/` pure (only `zod` imports).
- Use relative imports across the repository (no path aliases).
- Never commit secrets, `.env` files, or unmanifested binary assets.
