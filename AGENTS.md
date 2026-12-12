# AGENTS.md

Repo: `JTKC00/KcalCue`

## Pre-commit Hooks

- `lefthook.yml` configures a parallel `pre-commit` hook that runs ESLint (`npx --no-install eslint --no-warn-ignored`) on staged `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, and `.tsx` files and aborts the commit on any non-zero exit code.
- Hooks are installed automatically via `package.json` `prepare` on local `npm install`, and skipped cleanly when `CI=true` or `.git` is absent.
- Run manually against staged files: `npx lefthook run pre-commit`

## Local Verification Commands

- `npm run lint` — ESLint across the repository
- `npm run typecheck` — TypeScript check (`tsc --noEmit`)
- `npm test` — Vitest unit and integration suite
- `npm run eval` — deterministic evaluation suite
- `npm run eval:milk-shadow` — offline milk-serving shadow comparator gate
- `npm run build` — Next.js production build
