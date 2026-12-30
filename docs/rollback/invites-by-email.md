# Invites by email and text

Pre-merge `main` is `54214ebbf84331597293395f3451667c649ac045`. Barn team invites and horse co-owner invites can email and text people who are not on Stayblz yet, behind `FEATURE_INVITES_BY_EMAIL=on`. Texts use the Stayblz pool when `FEATURE_SMS` and `FEATURE_SMS_SELF_SERVE_NUMBERS` are both `on`. Flag off keeps today's routes. Migration `202701100001_invites_by_email.sql` is additive and is not applied by deploy. pm2 stays fork mode, 1 instance.

To roll this back, set `FEATURE_INVITES_BY_EMAIL` off with Actions → "Turn off invites by email", revert the squash-merge, or deploy `54214ebbf84331597293395f3451667c649ac045`. If the migration was applied, run `migrations/202701100001_invites_by_email.down.sql` after the code rollback. Rollback SHA: `54214ebbf84331597293395f3451667c649ac045`.
