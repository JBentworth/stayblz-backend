# Account deletion policy

Stayblz LLC. This is the policy the public `/delete-account` page should match once signed-in deletion is on.

## Who can delete

Only the signed-in account owner can start deletion of that account. Stayblz does not delete an account from a forged, signed-out, or cross-account request.

A superadmin account cannot be deleted from the app, so the platform is not left without an owner. A suspended account cannot sign in, so that person still emails support.

Until `FEATURE_ACCOUNT_DELETION` is exactly `on`, the in-app routes stay hidden. The public page can keep the email request path.

## How deletion starts

The signed-in person must:

1. Type `DELETE`.
2. Enter the current password, **or** have signed in within the last 15 minutes.

The request is rate-limited. An optional `Idempotency-Key` makes a retry return the same answer.

Deletion finishes in the same request. There is no 30-day wait for the in-app path.

## What is deleted or anonymized

- Profile: name, email, phone, country, city, organisation, bio, racing and community roles, marketing opt-in, avatar, Google link, and passkeys.
- Personal-only rows: follows, watchlist, racing notes and preferences, push tokens, notification settings, blocks.
- Sign-in: every session is revoked, the Auth identity is banned, and the Auth email is replaced so the address can be used again.
- Horses that belong only to this account, with no accepted co-owner and no pending or active caretaker, are removed with their own records.
- Marketplace listings stay, with the seller shown as **Deleted user**.
- Chat messages stay in the other person's thread. The sender label becomes **Deleted user**. The message text is kept because the other person already received it.

## What is kept

- Billing, invoices, payments, refunds, payouts, ledger, and tax records. Invoice snapshots stay. Saved payment-method holder names are cleared and the methods are marked removed.
- `account_events` (append-only). The closed account id stays on those rows.
- Shared barns, partnerships, horses with a co-owner, and horses in someone else's care.
- Other people's messages, posts that others commented on, and care records on a kept horse.

## Shared barns

If this person is the only owner of a barn that still has other active members, Stayblz hands the barn to the longest-standing remaining manager, or to a remaining member if there is no manager. The previous owner's payout bank on that barn is cleared. If no remaining member can take the barn (for example every candidate already owns ten barns), deletion stops and the person is asked to hand the barn over first.

A barn with no other members stays, owned by the closed account, so invoices and receipts still have a stable name.

## Horses

- Lead owner with an accepted co-owner: lead ownership moves to the longest-standing accepted co-owner.
- Horse in a trainer, vet, or farrier's care, or still co-owned: the horse stays. Visibility becomes private. The closed account remains the recorded lead owner only when no co-owner can take it.
- Horse in someone else's care is not deleted.

## Subscriptions

Active, trialing, past-due, and incomplete Stayblz plans are canceled immediately so the closed account is not charged again. If a payment is still pending or processing, deletion waits until that payment finishes.

## After deletion

The person is signed out. Signing in again fails. The closed profile shows as Deleted user wherever a name is still needed.
