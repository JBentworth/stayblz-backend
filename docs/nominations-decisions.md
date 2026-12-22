# Nominations: decisions needed

Open on 2026-12-23. Each line says what happens today, so leaving it is also a choice.

## Before release

1. **Settled by the original instructions: seed leads are staff only.** Members no longer see the 374 seed races or their 1,835 unverified deadlines. Still open: who checks them against the official forms, and in what order. The Shop lists only published database races until then.
2. **Settled: a race taken offline stays offline.** Its seed copy no longer replaces it for members.
3. **What happens to records published before the Stage 1 guard?** They stay visible. Run the three read-only checks in `nominations-api.md`, then verify them again, take them offline, or undo the old batches. Payees verified before the official-link rule are the same question.
4. **Can a trainer with edit access save without the owner's approval?** Today yes, also when the horse has `require_approval`. Only co-owners wait.

4a. **How is a race open to other or mixed breeds published?** A race stores only `quarter_horse` or `thoroughbred`, and publishing now needs one of them. Another value needs a migration.

## Before nomination mail is turned on

5. **Can a co-owner mail a check without approval?** Today yes: starting a mailing does not look at `require_approval`.
6. **Who checks a held mailing, how soon, and what is the member told?** When PostGrid's answer is unclear, the payment is neither refunded nor sent again. The member sees "Preparing the envelope".
7. **Is the $9 fee part of a refund?** Today the whole payment is refunded.
8. **Are bank payments accepted?** Without a trusted card payment time the mailing is held for staff.

## Can wait

9. **"Also alert trainers":** the switch is saved but does nothing. Trainers with edit access follow their own switch. Remove it, or let the owner decide for them?
10. **Two horses in one race:** a person gets one bell per deadline, so it names only one of the horses. One bell per horse, or one that names them all?
11. **Personal reminders:** they are still sent after the deadline goes offline, the person loses access to the horse, or, for older ones, the race turned out to be a seed lead. When members can't open the race, the reminder names it, points to the official form, and links to `/nominations`. Stop them?
12. **Paid marks:** `paid` can't become `confirmed` after the deadline, and moving a mark back keeps its payment details. Keep both?
13. **Track page refresh:** `NOMINATIONS_HUB_REFRESH` reads official track pages on a schedule. The plan asks for approval before any automated fetching.

## Stage 2, not started

Race-day events stay published after an edit and are outside the database guard. Deadline verification and its source record, and a due-date change and its reminders, are separate saves (L3 and L4 in the handoff).

When "Breed not set" reads 0 in the admin screen, `fillSeedBreed` can be removed: it is the last seed value members get.
