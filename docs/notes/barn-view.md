# Barn View notes

PR #473. These notes stay out of `PROJECT_NOTES.md` so later merges with `main` do not conflict there.

- 2026-12-30: Jason approved shipping Barn View V1. Barn View stays hidden unless `ENABLE_BARN_VIEW` is exactly `on`.
- Routes stay on `/api/barn-view` only. They do not mount under `/api/workspace/reproduction`.
- Additive migration: `migrations/202701090001_barn_view.sql`, after main's `202701080002_pregnancy_soft_delete.sql`. Pair: `migrations/202701090001_barn_view.down.sql`. Deploy does not apply it.
- Apply by hand: Actions → "Apply Barn View migration".
- Flag on: Actions → "Turn on Barn View" (`.github/workflows/barn-view-flag-on.yml`).
- Flag off: Actions → "Turn off Barn View" (`.github/workflows/barn-view-flag-off.yml`).
- Merged `origin/main` `54214ebb`. `PROJECT_NOTES.md` and `docs/rollback.md` match `main`. Barn View notes live in this file and `docs/rollback/barn-view.md`.
- Do not merge until asked. Rollback SHA: `54214ebbf84331597293395f3451667c649ac045`.
