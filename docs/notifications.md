# Notifications

Everything Stayblz tells people goes through one list (`chat_alerts`), one registry and one set of settings, and
reaches them three ways: the **bell** (saved, every device), the **open app** (the unread long-poll wakes up at once),
and **Web Push** (phone/computer notifications, even with Stayblz closed).

Migration: `202612030002_notifications_everywhere.sql`. Code: `src/lib/notify.ts`. Frontend: `src/notifications/`.

## The rules (user, 2026-12-03)

1. **Only what's yours.** An alert goes to the people an action is about: the post's author, the invited person, the
   stable's owner and managers… never "everyone who might be interested". The SQL drops the person who did it,
   suspended accounts, and non-admins for staff-only kinds.
2. **Every alert has a setting.** Each kind belongs to a category; each person picks per category: *Notify me*
   (device + bell), *Bell only*, or *Off* (nothing is saved). Chat and calls keep their own switches. Account security
   can't be lowered; billing can't be turned off. Stayblz news defaults to *Bell only*.
3. **Never twice.** Pass a `ref` (e.g. `like:<post>:<person>`) when repeating the action would repeat the alert.
4. **Never slows a request.** `notify()` is fire and forget, ordered, and never throws.
5. **Words come from the server.** Title + body + link (a path on this site). `{actor}` becomes the actor's name.
   The app draws any kind it doesn't know with these words, so new kinds need no frontend change.

## Adding notifications to a new feature

1. **Register the kind** in a new migration (pick a category, or add one — it then appears in everyone's settings
   automatically; only admins see `audience = 'staff'` ones, and only admins + Team tasks members see `audience = 'board'` ones):

   ```sql
   insert into public.notification_kinds (kind, category) values ('vet_visit', 'stables')
     on conflict (kind) do update set category = excluded.category;
   -- A new category:
   insert into public.notification_categories (key, label, description, sort, default_level)
     values ('vets', 'Vet visits', 'Visits booked for your horses.', 65, 'all') on conflict (key) do nothing;
   ```

2. **Add it to `NOTIFY_KINDS`** in `src/lib/notify.ts` (TypeScript and `tests/notifications_everywhere.test.cjs`
   check that every `notify()` uses a registered kind).
3. **Call it right after the action succeeded**, with only the people involved:

   ```ts
   notify({
     kind: "vet_visit",
     to: [horse.owner_id],
     actor: me.id,
     title: "Vet visit booked",
     body: "{actor} booked a vet visit for Fixture Horse on Tuesday.",
     link: `/inventory/${horse.id}`,
     ref: `vet:${visit.id}`,
   });
   ```

   Need a lookup first (a name, a team list)? Use `notifyAfter(async () => ({ ...notice }))`.
4. **Optional:** a badge and a fallback page for a new category in the frontend's `chatAlertView.ts`
   (`CATEGORY_BADGE`, `CATEGORY_HOME`). Without them it shows "•" and opens the link.
5. Test it: a case in `tests/notifications_everywhere.test.cjs` that the right person gets it and nobody else does.

Security events don't need any of this: add a line to `SECURITY_WORDS` in `src/lib/securityAlerts.ts` and record the
event with `accountStore.record(...)`.

Engagement rules, channel fallback, and the new pull-back types are in `docs/alerts.md`. Migration `202612290001_alert_engagement.sql` is not applied by deploy.

## What notifies today

| Category | What | Who |
| --- | --- | --- |
| Stayblz Chat | messages, requests, mentions, replies, reactions, groups, friends | the chat's members (mute/blocks respected) |
| Calls and meetings | ringing (Paddock), missed calls, invitations, meeting started, **meeting reminders** (`lib/paddockReminders.ts`, every minute, once per date: host, co-hosts, invited people, the linked stable; never removed people) | the people called/invited |
| Account security | new-device sign-in, password changed, 2-step on/off, wrong 2-step code (≤1/hour), signed out everywhere | the account owner |
| Billing and payments | bills, payments, failed/upcoming charges, refunds, payouts | the client / stable staff / subscriber |
| Your stables | invited (if they have an account), joined, role changed, removed, left, handed over, deleted | the person it's about, or owner + managers |
| My horses | co-owner invites, edits, approvals | the horse's owners |
| Racing you follow | entries, scratches, results, workouts, jockey/trainer changes | followers (chosen in My racing) |
| Racing you follow | tune-in 10 minutes before a followed horse runs (`lib/raceTuneIn.ts`, every minute). Off unless `FEATURE_RACE_TUNE_IN` is exactly `on`. Once per follower per race. Skips a scratch, an unknown post time, and a race that has started | SQL `race_tune_in_audience`: Virtual Stayblz list owner, stable members of a list that holds the horse, lead owner and accepted co-owners of a linked owned horse with race alerts on, and a published racing-horse or family follow. Mutes and entry alerts off are left out |
| Community | likes (once per person) and comments on your post | the post's author |
| Stallions | your breeding request's status; your listing hidden/unhidden by the team | the breeder / the owner |
| Marketplace | your listing removed by the team | the seller |
| Stayblz news | a published Updates post (≤3 days old) | every active member, once |
| For admins | someone new joined | active admins and superadmins |
| Horse follow prompts | another member followed a horse, or added one to Virtual Stable (`lib/horseDiscovery.ts`, once per person per 24 hours and once per horse, bell and Web Push only) | active members who have not turned the category off and do not already follow that horse |
| Your racing week | Monday summary of real entries, results, and stakes or auction dates (`lib/weeklyDigest.ts`, 8:00 AM Denver, once per ISO week). Off until the member turns it on | members who opted in and have something real to report |
| Getting Started reminders | Day 1 and Day 3 nudge to finish the dashboard setup list (`lib/onboardingNudges.ts`, every 15 min). Off until the member turns alerts on during setup. Bell and Web Push only. Never a barn's clients | the member, when they opted in and have not finished or dismissed Getting Started |
| Team tasks (`audience = 'board'`, 2026-12-11) | given a task, comments, @mentions, a step change ("ready for your QA check" to the reporter), due tomorrow / today / overdue (`lib/teamTaskReminders.ts`, every 15 min, from 8 AM Utah, once per step), added to the board | the task's people + its reporter; mentions only to the person named |
| My horses | a nomination or payment mark changed by someone else; a payment coming up (`lib/nominationReminders.ts`, every 15 min, at 9 AM in the person's timezone, default America/Denver, 14, 7, and 1 days before, once per person and deadline and offset; trials and finals 7 and 1 days before; plus extra reminders they set; bell and Web Push only) | the horse's owners and trainers who can mark a nomination, when their own switch is on |
| Live racing | Stayblz TV going live, or a followed horse close to post (`lib/alertTriggers.ts`) | followers of that horse or track, and members who opted into live racing |
| Follows | someone followed your horse, profile, or farm | the owner |
| New on Stayblz | daily note when a matching member joins; welcome day 0 / 1 / 3 | existing members; the new member |
| Horses added | a followed person or a followed sire/dam/stallion connection added a horse | those followers |
| Results ready | results posted for a track viewed or followed today | those members |
| Come back / Your week | 7- and 14-day win-back, and Monday 8 AM user-time summary, real facts only | the member |
| Turn on alerts | one nudge a week while push is off, after signup or the first follow | the member |
| Horse races in 10 min | personal alert about 10 minutes before a followed or Virtual Stayblz horse races (`lib/preRaceAlerts.ts`). Off until `ALERT_PRE_RACE=on`. Skips the daily push cap | followers of that horse |
| Followed horses racing soon | community note when a horse another member follows races in about 10 minutes. Off until `ALERT_PRE_RACE_BROADCAST=on`. At most 3 a day | other active members who do not follow that horse |

## Phones and iPhones

- iPhone/iPad: notifications only work in the Home Screen app (Safari → Share → Add to Home Screen), iOS 16.4+.
  The setup guide (`NotificationSetup.tsx`) walks people through it. Apple drops a device that gets a push without a
  visible notification, so `public/sw.js` always shows one there.
- Devices re-register on every visit, and when the browser renews its push address (`pushsubscriptionchange`).
- The app-icon badge counts unread chats plus unread non-chat alerts.

## Server settings (owner)

Push needs **`PUSH_VAPID_PUBLIC_KEY`, `PUSH_VAPID_PRIVATE_KEY`, `PUSH_CONTACT`** on the API server — **the same pair
as before**: every device registered with the public key, so new keys mean everyone has to turn alerts on again.
The pair is in the local `stayblz-backend/.env` (never print or commit it).

Check: `https://stayblz-app.com/api/status` → `"pushAlerts": "on"`, the `/status` page ("Alerts while Stayblz is
closed: Working"), and the server log at start ("Web Push on" / "WARNING: Web Push is OFF").

**2026-11-27 → 12-03:** production ran without these keys after the move off the original Render service (gope, then
EC2): alerts were saved to the bell but no push was delivered and no new device could register.

On EC2 (nginx + pm2): add the three lines to `~/stayblz-backend/.env` (the file `lib/loadEnv.ts` reads; the deploy
keeps it), then run `cd ~/stayblz-backend && pm2 reload ecosystem.config.cjs --update-env`.
