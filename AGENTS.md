# AGENTS.md

Repo: `JTKC00/KcalCue`

## Pre-commit Hooks

- `lefthook.yml` configures a parallel `pre-commit` hook that runs ESLint (`npx --no-install eslint --no-warn-ignored --max-warnings=0`) on staged `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, and `.tsx` files and aborts the commit on any ESLint error or warning.
- Hooks are installed automatically via `package.json` `prepare` on local `npm install`, and skipped cleanly when `CI=true` or `.git` is absent.
- Run manually against staged files: `npx lefthook run pre-commit`

## Formatting and Verification Commands

Run these local checks before pushing so local verification matches `.github/workflows/ci.yml`:

- `npm run format` — format files in-place with Prettier
- `npm run format:check` — read-only Prettier formatting check (enforced in CI)
- `npm run lint` — ESLint check (`eslint . --max-warnings=0`; fails on warnings)
- `npm run typecheck` — TypeScript type check (`tsc --noEmit`)
- `npm test` — Vitest unit and integration tests
- `npm run eval` — deterministic evaluation suite
- `npm run eval:milk-shadow` — offline milk-serving shadow comparator gate
- `npm run build` — production Next.js build
