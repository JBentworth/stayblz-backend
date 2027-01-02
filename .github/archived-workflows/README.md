# Archived GitHub workflows

These files are kept for history. GitHub Actions does not run workflows from this folder.

They were one-off production migration applies, one-off database setup jobs, or a branch-only Hip AI preview. New schema changes go through Actions → **Apply migration** (`.github/workflows/apply-migration.yml`) or a new file under `db/apply-requests/`.

Kept in `.github/workflows/`:

- Apply migration, Apply server flags
- CI: Tests and security, CodeQL, Commit history, Security audit, Stallion stud-fee regression
- Deploy to EC2, Post-deploy smoke, AI Fill live golden checks
- Re-runnable Claim Game fill/import jobs and flag/env workflows
