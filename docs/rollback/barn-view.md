# Barn View rollback

PR #473. These notes stay out of `docs/rollback.md` so later merges with `main` do not conflict there.

Pre-merge `main` is `54214ebbf84331597293395f3451667c649ac045`. Barn View stays behind `ENABLE_BARN_VIEW === "on"`. The additive file is `migrations/202701090001_barn_view.sql`, after `202701080002_pregnancy_soft_delete.sql`. Pair: `migrations/202701090001_barn_view.down.sql`. Deploy does not apply it. Apply by hand with Actions → "Apply Barn View migration". Flag on/off: Actions → "Turn on Barn View" / "Turn off Barn View".

To roll this back, turn `ENABLE_BARN_VIEW` off with Actions → "Turn off Barn View", deploy `54214ebbf84331597293395f3451667c649ac045`, and reload. If the migration was applied, the tables can stay unused, or drop only them with the down file (with approval). Rollback SHA: `54214ebbf84331597293395f3451667c649ac045`.
