# Supreme Q Racing Challenge — attorney legal-review checklist

This checklist is for Jason Berry's equine and gaming counsel. It is not a legal opinion and it does not authorize live charges. Live Stripe keys remain refused in the API. Migrations `202612300003_challenge_ownership_compliance.sql` and `202612300004_challenge_esign_w9.sql` are additive, have down scripts, and are not applied by deploy.

Counsel should sign off on every item below **before** live Stripe charges, live Connect transfers, or production application of the challenge migrations.

## 1. Bona fide industry incentive, not public wagering

The Supreme Q Racing Challenge is designed as a closed Quarter Horse industry bonus program:

- Entry is limited to nominated offspring of enrolled stallions and the related industry parties (owners, breeders, stallion owners/farms, and, when configured, trainers and jockeys).
- Stallion program slots are uncapped. The first **50** slots are Founding slots with a locked renewal rate. Later waves step the base fee up.
- Money in is nomination, stallion, and sustaining fees from those industry participants.
- Money out is a published points-and-rank award to those same related parties after official race results.
- There is no public stake, no odds, no house bank against a predicted outcome, and no payment to a person who is not a verified related party of a nominated horse.

**Counsel questions**

1. Does this fee-in / award-out structure qualify as a bona fide breed or industry incentive in every state where Stayblz will accept nominations?
2. Are any states treating a points-based owner/breeder/stallion bonus as a lottery, gambling, or prize promotion that needs registration, bonding, or a different prize structure?
3. Must official rules, fee schedule, and award weights be published and frozen before the first paid nomination?
4. Can Stayblz keep a 20% admin reserve without that reserve being characterized as a wagering takeout?
5. Are uncapped stallion program slots, Founding locked renewal rates, one stallion swap per season, and slot transfer acceptable for the published program rules?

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

## 3. Mandatory W-9 / 1099 tax-reporting gate and Stripe Connect

Every related-party payee — owner, breeder, stallion owner/farm, trainer, and jockey — must have a **verified** W-9 on file in `challenge_w9_submissions` before any Challenge payout is disbursed.

- `POST /api/challenge/w9` stores legal name, tax classification, address, TIN type, and **TIN last four only**. Full SSN or EIN values are refused and never stored or returned.
- An admin reviews the packet at `POST /api/challenge/admin/w9/:id/review`.
- `GET /api/challenge/w9/me` returns `payoutReadiness` with `ownershipVerified`, `w9Status`, `stripeReady`, `eligibleForPayout`, and `blockingReasons`.
- Missing or unverified W-9s hold the share as `pending_tax_form`. The quarter stays locked until those holds clear.
- Connect transfers also require Stripe Connect account status `ready`.
- Stayblz will issue 1099 information returns for reportable Challenge awards. Backup withholding applies if a W-9 is missing or TIN matching fails.

The current code stays in Stripe **test mode**. Live secret or publishable keys are refused. Live-mode webhook events are ignored.

**Counsel questions**

1. Confirm each payee is a U.S. person or document the non-U.S. withholding path (W-8BEN / W-8BEN-E) before any non-U.S. claimant is paid.
2. Confirm 1099-MISC or 1099-NEC reporting thresholds and who is the payer of record (Stayblz vs. a program trust).
3. Confirm backup withholding if a W-9 is missing or TIN matching fails.
4. Confirm Stripe Connect Express (or the chosen account type) is an acceptable disbursement rail for these industry awards.
5. Confirm sales-tax or fee-tax treatment of nomination and sustaining fees, if any.
6. Confirm that storing TIN last four plus an uploaded W-9 image is an acceptable retention pattern, with the full TIN remaining only on the signed form image under restricted access.

## 4. Native Stayblz ESIGN / UETA signatures, rules acceptance, and state eligibility

Stayblz records Challenge signatures in `challenge_signatures` instead of DocuSign or Dropbox Sign. Each row stores the document type (`stallion_agreement`, `nomination_rules`, `w9_certification`, `payout_terms`), document version, SHA-256 document hash, signer name and email, typed or drawn signature payload, ESIGN consent (`consent_accepted` must be true), IP address, user agent, and signed-at timestamp.

`POST /api/challenge/signatures` refuses a signature unless `consentAccepted === true`. `GET /api/challenge/signatures/me` returns the signed-in user's audit trail, newest first.

`challenge_config.excluded_states` is a configurable list of two-letter state codes. Default is empty. `challenge_config.active_rules_version` defaults to `2026-v1`.

When `POST /api/challenge/nominate` receives `participantState`, a listed excluded state is refused with HTTP 403 and code `state_excluded`. When `rulesVersion` / `rulesAcceptedAt` (or `rulesAccepted: true`) are supplied, they are stored on the nomination. Existing nomination clients that omit those fields continue to work.

**Counsel questions**

1. Which states must be excluded at launch, and who updates `excluded_states` after a legal change?
2. Must rules acceptance be mandatory before the first paid nomination, or is the current optional recording enough for a closed beta?
3. Does the native Stayblz ESIGN/UETA audit trail (consent, intent, hash, signer identity, IP, user agent, timestamp) satisfy electronic-signature and record-retention rules in the operating states?
4. Are there state prize, bonding, or notice filings required even for an industry-only incentive?
5. How should Stayblz treat a participant who later moves into an excluded state after nomination but before payout?

## 5. Nationwide operating guardrails already in code

- Stripe test mode only; live keys refused; `livemode: true` webhooks ignored.
- No production database migration is applied by this change.
- Stallion enrollment is capped at 50.
- Unverified related parties cannot receive a Connect transfer.
- Every related-party payout also requires a verified W-9; missing tax forms stay `pending_tax_form`.
- Connect transfers also require Connect `ready`.
- Native Stayblz e-signatures store consent, document hash, and signer audit fields.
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
