# AGENTS.md

Repo: `JTKC00/KcalCue`

## Formatting and Verification Commands

Run these local checks before pushing so local verification matches `.github/workflows/ci.yml`:

- `npm run format` — format files in-place with Prettier
- `npm run format:check` — read-only Prettier formatting check (enforced in CI)
- `npm run lint` — ESLint check
- `npm run typecheck` — TypeScript type check (`tsc --noEmit`)
- `npm test` — Vitest unit and integration tests
- `npm run eval` — deterministic evaluation suite
- `npm run eval:milk-shadow` — offline milk-serving shadow comparator gate
- `npm run build` — production Next.js build
