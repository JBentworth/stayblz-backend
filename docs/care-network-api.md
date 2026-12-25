# Care network API (phase 1)

Stayblz records who may work on a horse. It does not establish legal ownership. This phase does not create bills, charge cards, or send email or SMS. `defaultPayer` and `canBill` are stored for a later billing phase. `billingEnabled` is always `false`.

Every ownership response includes:

```text
Stayblz does not establish legal ownership. Ownership is recorded by The Jockey Club (Thoroughbreds) and AQHA (Quarter Horses).
```

The field is `disclaimer`.

Vet and farrier are profile labels (`communityRoles`), not permissions. Access comes only from a send.

`registryDocumented` is true only when a Jockey Club (Thoroughbred) or AQHA (Quarter Horse) filing has been matched. `owned` is the old name for that same flag. A bill of sale, a self-attested claim, or a previous owner's confirmation on Stayblz never sets it. A provider is never returned as an owner.

Breed is `thoroughbred` or `quarter_horse`. Once a filing is documented, the horse's breed text is locked. Registry is `JC` or `AQHA` and must match the breed.

Horse states: `unverified`, `claim_pending`, `held`, `registry_documented`, `rejected`. The documented state is copied from a `registry_evidence` row. Staff do not type it in.

## Claim

`POST /api/my-horses/:id/claim` (the lead owner). 10 per hour.

JSON, for a note that is not a registry filing:

```json
{ "evidence": "transfer", "breed": "quarter_horse" }
```

`evidence` may also be `bill_of_sale` (a file upload). Those stay `claim_pending` until a registry filing matches. Staff `document` on them returns **409** `{ "error": "...", "code": "not_registry_filing", "disclaimer": "..." }`.

A registry filing is the raw file (JPG, PNG, WebP or PDF, up to 10 MB). Fields go on the query string:

`?evidence=registration&breed=thoroughbred&registry=JC&registrationNumber=ABC&documentName=Ann%20Archer`

`evidence` for a filing is `registration`, `jc_transfer`, or `aqha_transfer`. `registry` is `JC` or `AQHA` (or "Jockey Club" / "AQHA"). `documentName` is the name printed on the document.

**201**

```json
{
  "claim": {
    "id": "uuid", "horseId": "uuid", "status": "claim_pending", "evidence": "registration",
    "breed": "thoroughbred", "registry": "JC", "registrationNumber": "ABC",
    "documentType": "registration", "documentName": "Ann Archer", "hasFile": true,
    "createdAt": "2026-12-12T00:00:00.000Z"
  },
  "disclaimer": "Stayblz does not establish legal ownership. Ownership is recorded by The Jockey Club (Thoroughbreds) and AQHA (Quarter Horses)."
}
```

`status` is `held` when another person has a claim with the same registration number, or the same name, foal year and breed. Neither horse is `registryDocumented` until one filing is matched.

`POST /api/my-horses/:id/claim/confirm` — the previous owner confirms a Stayblz transfer note. This does not document ownership. **200** `{ "ok": true, "documentsOwnership": false, "disclaimer": "..." }`.

A community horse includes `ownershipStatus` (`unverified`, `claim_pending`, `held`, `registry_documented`, or `rejected`), `registryDocumented`, `owned` (same boolean as `registryDocumented`), `registry`, `registrationNumber`, `ownershipFrozen`, and `disclaimer`. Those fields are left out when `FEATURE_OWNERSHIP_STATES` is off.

## Registry evidence

`registry_documented` is set from a row in `registry_evidence`, not from a typed status.

Columns: `owner_horse_id`, `registry` (`JC`|`AQHA`), `registration_number`, `owner_name_on_record`, `event` (`registration`|`transfer`|`ownership_confirmation`), `source` (`staff_review`|`registry_email`|`registry_feed`), `raw_reference` (message id or file), `parsed`, `match_confidence` (0 to 1), `matched_at`, `reviewer`.

Automatic match: `registry_email` or `registry_feed` with registry, registration number, and owner name equal to the claimant (names compared with case, accents, and punctuation folded), and the registry matching the breed. Confidence is 1. The horse becomes `registry_documented`, an activity row `registry_matched` is written, and the claimant gets a bell alert. Anything lower, or two claims on the same number, stays unmatched for staff. Those claims are `held`.

`POST /api/internal/registry-evidence` — server only. Header `Authorization: Bearer <REGISTRY_INGEST_SECRET>` (at least 32 characters) or `x-stayblz-registry-secret`. No mailbox and no registry client are connected. A missing or wrong secret is **401**.

Email stub (the parsers in `src/lib/registryParsers.ts` read only this labeled shape):

```json
{
  "source": "registry_email",
  "messageId": "jc-msg-1",
  "raw": "The Jockey Club confirmation\nRegistration: TB123\nOwner: Ann Archer\nEvent: registration\n"
}
```

`Event` is `registration`, `transfer`, or `ownership_confirmation`. A Jockey Club message must mention "Jockey Club". An AQHA message must mention "AQHA".

Feed stub, already parsed:

```json
{
  "source": "registry_feed",
  "registry": "AQHA",
  "registrationNumber": "123",
  "ownerNameOnRecord": "Ann Archer",
  "event": "registration",
  "messageId": "feed-1",
  "parsed": {}
}
```

**201**

```json
{
  "evidence": {
    "id": "uuid", "registry": "JC", "registrationNumber": "TB123", "ownerNameOnRecord": "Ann Archer",
    "event": "registration", "source": "registry_email", "matchConfidence": 1,
    "matchedAt": "2026-12-12T00:00:00.000Z", "ownerHorseId": "uuid"
  },
  "outcome": "documented",
  "disclaimer": "..."
}
```

`outcome` is `documented`, `transfer_hold`, or `queued`.

## Staff

Admin or superadmin. This is the fallback when an automatic match does not land.

`GET /api/admin/care/claims?status=claim_pending` — also `held`, `registry_documented`, `rejected`.

`GET /api/admin/care/evidence` — filings with no `matched_at`.

`POST /api/admin/care/claims/:id`

```json
{ "decision": "document", "note": "Certificate matches." }
```

`decision` is `document` or `reject`. `document` writes a `staff_review` evidence row from the uploaded JC or AQHA filing (certificate or filed transfer, in the claimant's document name, breed-correct registry and number) and derives `registry_documented` from that row. **200** `{ "claim": { "id": "uuid", "status": "registry_documented", "breed": "quarter_horse" }, "disclaimer": "..." }`.

Documenting one claim rejects the other claims with the same match key. The documented horse's breed is locked.

## Transfers

Both parties confirm. The buyer uploads registry proof (a JC transfer, an AQHA transfer report, or a new certificate in the buyer's name). Then either a matching `transfer` evidence row from `registry_email` or `registry_feed` starts the hold, or staff approve as the fallback. Ownership changes only after 72 hours with no dispute. A dispute freezes the horse. No email or SMS. The audit is `GET /api/my-horses/:id/activity`.

`GET /api/my-horses/:id/transfers` — the lead owner. **200** `{ "transfer": null }` when nothing is open, or the newest transfer still in `buyer_requested`, `owner_started`, `both_confirmed`, `staff_approved`, or `disputed`.

`POST /api/my-horses/:id/transfers` — the current documented owner starts it. 10 per hour.

```json
{ "buyerId": "uuid" }
```

**201** `{ "transfer": { "id": "uuid", "horseId": "uuid", "sellerId": "uuid", "buyerId": "uuid", "status": "owner_started", "documentType": null, "registry": "", "registrationNumber": "", "documentName": "", "hasFile": false, "sellerConfirmedAt": "...", "buyerConfirmedAt": null, "holdUntil": null, "completedAt": null, "createdAt": "..." }, "disclaimer": "..." }`

`POST /api/ownership-transfers` — the buyer requests it and uploads the proof (raw file, query string `horseId`, `documentType`, `registry`, `registrationNumber`, `documentName`). Status `buyer_requested`.

`POST /api/ownership-transfers/:id/confirm` — the other party. The buyer, confirming an owner-started transfer, uploads the proof the same way. The current owner, confirming a buyer request, sends JSON `{}`. Status becomes `both_confirmed`. If transfer evidence already matches the buyer, the response status is `staff_approved` and `holdUntil` is 72 hours out.

`POST /api/ownership-transfers/:id/dispute` `{ "note": "Wrong buyer." }` — either party during the hold. Staff use `POST /api/admin/care/transfers/:id` `{ "decision": "dispute" }`. The horse's `ownership_frozen` flag is set. **200** `{ "ok": true, "status": "disputed", "disclaimer": "..." }`.

`POST /api/ownership-transfers/:id/settle` — either party, after `holdUntil`. **409** `{ "code": "hold", "holdUntil": "..." }` before that, and **409** `{ "code": "ownership_frozen" }` when disputed. On success the buyer becomes the lead owner and the filing on the horse is the buyer's. Status `completed`.

`GET /api/admin/care/transfers?status=both_confirmed` — also `buyer_requested`, `owner_started`, `staff_approved`, `disputed`, `completed`, `rejected`, `cancelled`.

`POST /api/admin/care/transfers/:id`

```json
{ "decision": "approve" }
```

`approve` (only from `both_confirmed`, with the buyer's file) writes `staff_review` evidence and starts the 72-hour hold. It does not change the owner yet. `reject` and `cancel` stop the transfer and unfreeze the horse. The current filing stays.

A matching registry transfer email or feed, after both parties have confirmed, does the same hold step without staff (`outcome` `transfer_hold`). The hold and the dispute window still apply.

## Breed confirmation

A hand-entered breed has `breed_source` `owner_entered`. The horse and barn inventory responses include `breedConfirmed` (true only when `breed_source` is `registry_confirmed`) and `breedConfirmationNeeded` (true when a breed is filled in and not yet confirmed). A community horse also includes `breedConfirmStatus`: `confirmed`, `in_review` while the newest certificate is still with staff, `no_match` when it was refused without a review, or `null` when nothing has been sent. `breedConfirmReason` is set when the owner name on a confirmed certificate does not match. The owner can still edit an unconfirmed breed. The `registry_documented` lock is unchanged.

`GET /api/my-horses/:id/registry-inbox` returns `{ "address": "reg-<32 hex chars>@stayblz-app.com" }`. The token is created once. The domain is `REGISTRY_INBOUND_DOMAIN` (default `stayblz-app.com`).

`POST /api/my-horses/:id/certificate` is the raw certificate (JPG, PNG, WebP, or PDF, up to 10 MB), 10 uploads an hour. It is stored privately and streamed back only to the owner at `GET /api/my-horses/:id/certificate`. There is no public URL. A labeled text layer is read by `extractCertificate` (`src/lib/certificateExtract.ts`); a future OCR adapter uses that same shape. The upload creates `registry_evidence` with source `certificate_upload`.

`POST /api/internal/registry-inbound` accepts forwarded mail. Send `Authorization: Bearer <REGISTRY_INBOUND_SECRET>` (at least 32 characters) or header `x-stayblz-registry-inbound`. A Resend `email.received` body works (`data.to`, `data.from`, `data.text`, `data.email_id`). A generic body with `to`, `from` or `originalFrom`, `text`, and `authenticationResults` works too. DNS is not configured here.

The mail counts as strong evidence only when the original sender domain is `aqha.org`, `jockeyclub.com`, or `registry.jockeyclub.com` and `authenticationResults` contains `dkim=pass` for that domain. Anything else is stored as `registry_email` and left for staff.

Auto-confirm requires all of: the registry matches the breed, the registration number fits that registry (AQHA is 4 to 8 digits with an optional trailing letter; The Jockey Club is up to two letters then 5 to 10 digits), and the horse name, sire, and dam each match at 0.95 or better. One registration number belongs to one horse. A second horse goes to staff review. If the recorded owner does not match the Stayblz owner, the breed is still confirmed and `ownerMismatch` is true, but `ownership_status` is left alone. Anything weaker stays in `GET /api/admin/care/evidence` with `needsReview: true`. Staff see the registry, number, owner on the record, confidence, whether the owner name mismatched, and whether the email authentication was `strong` or `unverified`.

**201** from the certificate route: `{ "breedConfirmed", "needsReview", "ownerMismatch", "confidence", "evidenceId", "disclaimer" }`.

A confirmed certificate is also saved on the horse as a registration document.

## Registry memberships

`GET /api/registry-memberships`, `POST /api/registry-memberships`, `PATCH /api/registry-memberships/:id`, `DELETE /api/registry-memberships/:id`. The signed-in owner only. Stayblz does not pay the registry.

```json
{ "registry": "AQHA", "memberId": "1234567", "expiresOn": "2027-01-01", "term": "12-month" }
```

`term` is `12-month`, `36-month`, `life`, or `other`. `life` does not need `expiresOn`. The response `status` is `current`, `expiring` (within 30 days), or `lapsed`.

When the status is `expiring` or `lapsed`, `renewal` is included. For AQHA the cost is `12-month $70; 36-month $180` when that fee is confirmed in `data/registry-documents.json`, otherwise `check current fee`. The link is `https://www.aqha.com/aqha-fees`. A Jockey Club renewal whose fee is not confirmed says `check current fee` and links to `https://registry.jockeyclub.com`.

`GET /api/my-horses/:id/filings/documents` uses the member fee when that registry membership is `current`, and the non-member fee otherwise. An expiring or lapsed membership adds the same `renewal` object on each document.

A bell alert is saved 30 days and 7 days before expiry (`push: false`). No email or SMS is sent.

## Breed

Creating or editing a personal horse (`POST` or `PATCH /api/community/horses`) requires a breed. Barn inventory (`POST` or `PATCH /api/inventory`) requires `breed` too. It is not filled in as Thoroughbred when the form leaves it out. Stallions already require one of `thoroughbred`, `quarter_horse`, `standardbred`, `arabian`, `paint`, `appaloosa`, `warmblood`, or `other`. If a stallion's registry is The Jockey Club or AQHA, it has to match that breed.

A claim, transfer proof, or registry evidence row is refused when the registry does not match the breed (`JC` with a Thoroughbred, `AQHA` with a Quarter Horse). **400** `registry_mismatch`.

Once `ownership_status` is `registry_documented`, the owner cannot change the breed (**409** `breed_locked`). Staff can:

`POST /api/admin/care/horses/:id/breed`

```json
{ "breed": "American Quarter Horse", "reason": "The certificate spells the breed out." }
```

The reason is required and is written on the horse's activity as `breed_changed`. The new breed still has to match the registry already on the horse. Linked barn rows are updated to the same breed.

## Registry filings

Every personal horse can prepare a registry form. Stayblz does not email or mail it. The owner submits it, then attaches the registry's confirmation.

`GET /api/my-horses/:id/filings/documents` lists the forms for that horse's breed. Thoroughbreds do not see artificial insemination or embryo-transfer forms. Quarter Horses do. Each document uses the names the profile reads: `breed` is `Quarter Horse` or `Thoroughbred`, `document` is the form name, and `fees` is the confirmed amount or `null` (the screen then says check current fee). `rush` is `{ "usd": 100, "feeStatus": "confirmed" }` only when that dollar amount is in the confirmed AQHA schedule. The Jockey Club rule book does not publish a rush registration fee, so Jockey Club documents have `rush: null`.

`POST /api/my-horses/:id/filings` `{ "documentType": "jc-transfer-of-ownership" }` creates a `draft` with `prefill` taken from the horse and the owner's name. The registry is `JC` or `AQHA` from the breed.

`PATCH /api/my-horses/:id/filings/:filing` updates `prefill` and may set `status` to `draft` or `ready_to_sign`. `ready_to_sign` needs a front, rear, left, and right photo. A three-quarter photo is optional. **422** `{ "code": "photos_required", "missing": ["rear", "left"] }` lists what is still missing.

`POST /api/my-horses/:id/filings/:filing/files?angle=front` uploads a JPG, PNG, WebP, or PDF (up to 10 MB). `angle` is `front`, `rear`, `left`, `right`, or `three_quarter`. Uploading the same angle again replaces that photo.

`POST /api/my-horses/:id/filing-photos/check?angle=front` (lead owner, 30 per 10 minutes) checks one photo. Send the image as the body. **200** `{ "ok": true, "issues": [] }`. `issues` is any of `legs_hidden`, `face_hidden`, `dirty_or_blanketed` (blanket, wraps, boots, fly mask, or heavy mud), `blurry`, `too_dark`, `wrong_angle`. Add `&filing=<id>` to store the photo on that filing. Markings are drawn only after all four required photos passed, and they stay `needs_owner_confirmation`. When no AI key is set, the same call returns `{ "ok": true, "issues": [], "skipped": true }` and draws nothing.

`POST /api/my-horses/:id/filings/:filing/submit` `{ "submittedVia": "portal" }` — also `mail` or `email`, meaning how the owner sent it. The four photos are required. Status becomes `submitted`.

`POST /api/my-horses/:id/filings/:filing/confirm` attaches the registry confirmation and creates `registry_evidence`, then runs the same auto-match. Paste the message as `raw`, or send `registrationNumber`, `ownerNameOnRecord`, and `event`. **200** `{ "filingId", "status": "confirmed", "evidence", "outcome", "disclaimer" }`. `outcome` is `documented`, `transfer_hold`, or `queued`.

`GET /api/my-horses/:id/filings` lists the horse's filings.

## Send

`POST /api/my-horses/:id/send` (lead owner). 20 per hour.

```json
{
  "providerType": "trainer",
  "providerId": "uuid",
  "email": "",
  "phone": "",
  "access": "edit_records",
  "paperIds": ["uuid"],
  "recordIds": ["uuid"],
  "defaultPayer": "trainer"
}
```

`providerType` is `trainer`, `vet` or `farrier`. `access` is `view`, `edit_records` or `edit_records_and_bill`. `defaultPayer` is `owner` or `trainer`. Pass `providerId` or an email or phone. An email that already belongs to a member is treated as that member. Nothing is emailed or texted.

Who can grant access:

- `registry_documented`: `view`, `edit_records`, or `edit_records_and_bill`
- `claim_pending`: `view` only (**403** `registry_required` for anything higher)
- `unverified`, `held`, or `rejected`: `view` is **403** `not_documented`. Edit access is **403** `registry_required`
- a frozen horse: no new edit access (**403** `ownership_frozen`)

Ending access is always allowed. Changing the level writes `access_changed` on the activity log.

**201** for someone already on Stayblz: `link` and `suggestedText` are null. They get a bell alert.

```json
{
  "provider": { "id": "uuid", "providerType": "trainer", "access": "edit_records", "defaultPayer": "trainer", "status": "pending", "canBill": false, "billingEnabled": false, "createdAt": "2026-12-12T00:00:00.000Z" },
  "link": null,
  "suggestedText": null
}
```

For a new person, `link` is `https://stayblz-app.com/care/invite/<token>?ref=<sender id>&utm_source=care&utm_medium=invite&utm_campaign=horse`. Signup already stores `ref` and the UTM fields. `suggestedText` is a sentence the sender copies into their own phone. The token lasts 14 days.

`canBill` is true only for `edit_records_and_bill`. No charge is made.

`GET /api/my-horses/:id/providers`

```json
{ "providers": [{ "id": "uuid", "providerType": "vet", "accountId": "uuid", "access": "view", "defaultPayer": "owner", "status": "active", "canBill": false, "billingEnabled": false, "createdAt": "...", "acceptedAt": "...", "endedAt": null }] }
```

`PATCH /api/my-horses/:id/providers/:pid`

```json
{ "access": "view", "end": true }
```

`end: true` stops access immediately. History stays.

**200**

```json
{ "provider": { "id": "uuid", "status": "ended", "access": "edit_records", "defaultPayer": "trainer", "canBill": false, "billingEnabled": false } }
```

`GET /api/my-horses/:id/activity`

```json
{ "activity": [{ "id": "uuid", "actorId": "uuid", "action": "sent", "summary": "Sent to a trainer", "createdAt": "..." }] }
```

## Provider

`GET /api/provider-invites` — pending invites for the signed-in person, or for their email.

```json
{ "invites": [{ "id": "uuid", "horseId": "uuid", "horseName": "Visit Horse", "breed": "Thoroughbred", "providerType": "trainer", "access": "edit_records", "createdAt": "..." }] }
```

`POST /api/provider-invites/:id/accept` and `POST /api/provider-invites/:id/decline`. 30 accepts per hour.

`POST /api/provider-invites/accept` `{ "token": "<64 hex chars>" }` accepts a link while signed in.

**200** `{ "ok": true, horseId, providerType }` or `{ "ok": true }` on decline.

A trainer's accept adds the horse to their Barn office (`member_horses.owner_horse_id`). A vet or farrier visit stays open until 30 days after the last record (`CARE_VISIT_DAYS`, default 30). After that, papers, records and photos close together. The records remain for the owner.

## Barn inventory

`GET /api/inventory` (stable member, `X-Stayblz-Stable`). The list includes `disclaimer`. Each item is the usual inventory fields plus:

```json
{ "ownerHorseId": "uuid", "registryDocumented": false, "owned": false, "ownerClaim": "claim_pending" }
```

`ownerHorseId` is the owner's horse, or `null` when the barn added the horse itself. `registryDocumented` and `owned` are true only when `ownerClaim` is `registry_documented`. `ownerClaim` is `unverified`, `claim_pending`, `held`, `registry_documented`, `rejected`, or `null`. `sentByOwner` is true only when `ownerHorseId` is set and `ownership` is `client`. A stable-owned horse linked from My horses keeps `ownership: "stable"` and `sentByOwner: false`.

## Records

`GET /api/horses/:id/records` — the lead owner and a co-owner see every record. A provider sees only the record ids named on the invite (`recordIds`), plus records they add later. A revoked grant, or a vet or farrier visit that has expired, gets **404**. A signed-in member with no grant gets **404**. No sign-in gets **401**.

`POST /api/horses/:id/records` — the lead owner, or a provider whose access is `edit_records` or `edit_records_and_bill`. A co-owner or a view-only grant gets **403**. The new record is added to that provider's invite so they can read it afterwards.

`GET /api/horses/:id/care` — `FEATURE_OWNERSHIP_STATES` off is **404**. Otherwise the lead, a co-owner, or an open grant. `{ role, access, canWrite, canTransfer, canSend, canClaim, horse }`. A co-owner has `canWrite: false` and `canTransfer: false`. Anyone else is **404**.

`GET /api/provider-invites/horses` — horses this member has an open care grant for. The same flag. `{ horses: [{ horseId, name, breed, providerType, access }] }`.

```json
{ "kind": "shoeing", "recordOn": "2026-12-12", "notes": "Reset", "shoeType": "steel", "front": "plain", "hind": "plain", "nextDue": "2027-02-12", "expiresOn": null }
```

`kind` is `exam`, `procedure`, `xray`, `vaccine`, `coggins`, `health` or `shoeing`. A health certificate or Coggins uses `expiresOn`. Shoeing `nextDue` notifies the owner and the active trainer.

**201**

```json
{ "record": { "id": "uuid", "horseId": "uuid", "providerId": "uuid", "authorId": "uuid", "kind": "shoeing", "recordOn": "2026-12-12", "notes": "Reset", "expiresOn": null, "shoeType": "steel", "front": "plain", "hind": "plain", "nextDue": "2027-02-12", "createdAt": "..." } }
```

`POST /api/horses/:id/records/:record/files` — raw JPG, PNG, WebP or PDF, up to 10 MB.

**201** `{ "file": { "id": "uuid", "name": "record.jpg", "type": "image/jpeg", "size": 6 } }`

`GET /api/horses/:id/records/:record/files/:file` streams the file after the same access check. There is no public file URL.

## Public preview

`GET /api/public/invites/:token` — no sign-in.

```json
{ "invite": { "horseName": "Visit Horse", "breed": "Thoroughbred", "senderFirstName": "Ann" } }
```

Nothing else. A bad or expired token is **404**.
