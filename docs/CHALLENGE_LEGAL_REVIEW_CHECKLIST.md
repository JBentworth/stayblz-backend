# Supreme Q Racing Challenge — attorney legal-review checklist

This checklist is for Jason Berry's equine and gaming counsel. It is not a legal opinion and it does not authorize live charges. Live Stripe keys remain refused in the API. Migration `202612300003_challenge_ownership_compliance.sql` is additive, has a down script, and is not applied by deploy.

Counsel should sign off on every item below **before** live Stripe charges, live Connect transfers, or production application of the challenge migrations.

## 1. Bona fide industry incentive, not public wagering

The Supreme Q Racing Challenge is designed as a closed Quarter Horse industry bonus program:

- Entry is limited to nominated offspring of enrolled stallions and the related industry parties (owners, breeders, stallion owners/farms, and, when configured, trainers and jockeys).
- Money in is nomination, stallion, and sustaining fees from those industry participants.
- Money out is a published points-and-rank award to those same related parties after official race results.
- There is no public stake, no odds, no house bank against a predicted outcome, and no payment to a person who is not a verified related party of a nominated horse.

**Counsel questions**

1. Does this fee-in / award-out structure qualify as a bona fide breed or industry incentive in every state where Stayblz will accept nominations?
2. Are any states treating a points-based owner/breeder/stallion bonus as a lottery, gambling, or prize promotion that needs registration, bonding, or a different prize structure?
3. Must official rules, fee schedule, and award weights be published and frozen before the first paid nomination?
4. Can Stayblz keep a 30% admin reserve without that reserve being characterized as a wagering takeout?

## 2. Ownership and role verification before any payout

No related-party share is disbursed until that claimant has a `verified` row in `challenge_ownership_verifications`.

Supported roles: `owner`, `stallion_owner`, `stallion_farm`, `breeder`, `trainer`, `jockey`.

Accepted proof types: AQHA registration, Jockey Club registration, transfer papers, stallion farm agreement, trainer license, jockey license.

The claimant submits the document reference and legal entity name. An admin reviews the packet, records notes, and the audit trail stores submit and review events. Race-record match is stored as `unmatched`, `matched`, or `mismatch` against the horse registration number on file.

Until verification:

- `POST /api/challenge/quarter/lock-and-disburse` writes `pending_verification` and does **not** create a Stripe Connect transfer.
- `GET /api/challenge/payout-ledger` exposes `ownershipStatus` on each `stakeholders[]` row.

**Counsel questions**

1. Are AQHA / Jockey Club papers, transfer documents, farm agreements, and racing licenses sufficient proof of the right to receive the corresponding share?
2. Who may claim for a partnership, LLC, or syndicate, and what extra authority documents are required?
3. How should Stayblz handle a mismatch between the nominator, the race-record owner, and the payout claimant?
4. What retention period applies to proof documents and review notes?
5. Is admin review enough, or is a third-party registry check required before the first live transfer?

## 3. W-9 / 1099 tax flow and Stripe Connect

Payouts also require:

- Stripe Connect account status `ready`
- W-9 status `verified` on `challenge_connect_accounts`

The current code stays in Stripe **test mode**. Live secret or publishable keys are refused. Live-mode webhook events are ignored.

**Counsel questions**

1. Confirm each payee is a U.S. person or document the non-U.S. withholding path (W-8BEN / W-8BEN-E) before any non-U.S. claimant is paid.
2. Confirm 1099-MISC or 1099-NEC reporting thresholds and who is the payer of record (Stayblz vs. a program trust).
3. Confirm backup withholding if a W-9 is missing or TIN matching fails.
4. Confirm Stripe Connect Express (or the chosen account type) is an acceptable disbursement rail for these industry awards.
5. Confirm sales-tax or fee-tax treatment of nomination and sustaining fees, if any.

## 4. Signed rules acceptance and state eligibility

`challenge_config.excluded_states` is a configurable list of two-letter state codes. Default is empty. `challenge_config.active_rules_version` defaults to `2026-v1`.

When `POST /api/challenge/nominate` receives `participantState`, a listed excluded state is refused with HTTP 403 and code `state_excluded`. When `rulesVersion` / `rulesAcceptedAt` (or `rulesAccepted: true`) are supplied, they are stored on the nomination. Existing nomination clients that omit those fields continue to work.

**Counsel questions**

1. Which states must be excluded at launch, and who updates `excluded_states` after a legal change?
2. Must rules acceptance be mandatory before the first paid nomination, or is the current optional recording enough for a closed beta?
3. Does the e-sign envelope plus stored `rules_version` / `rules_accepted_at` satisfy electronic-signature and record-retention rules in the operating states?
4. Are there state prize, bonding, or notice filings required even for an industry-only incentive?
5. How should Stayblz treat a participant who later moves into an excluded state after nomination but before payout?

## 5. Nationwide operating guardrails already in code

- Stripe test mode only; live keys refused; `livemode: true` webhooks ignored.
- No production database migration is applied by this change.
- Unverified related parties cannot receive a Connect transfer.
- Connect transfers also require W-9 `verified` and Connect `ready`.
- State exclusions are data, not hard-coded, so counsel can add states without a rewrite.
- Official rules version is stored on the nomination when the client sends it.

## 6. Sign-off block

Counsel name: ________________________________

Firm: ________________________________________

Date: ________________________________________

Approved to apply challenge migrations in production: yes / no

Approved to enable live Stripe charges: yes / no

Approved excluded-state list at launch: ________________

Required rule or process changes before launch:

________________________________________________________________

________________________________________________________________
