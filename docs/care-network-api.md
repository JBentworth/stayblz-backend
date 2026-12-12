# Care network API (phase 1)

Stayblz records who owns a horse and who is allowed to work on it. This phase does not create bills, charge cards, or send email or SMS. `defaultPayer` and `canBill` are stored for a later billing phase. `billingEnabled` is always `false`.

Vet and farrier are profile labels (`communityRoles`), not permissions. Access comes only from a send.

A horse is **owned** on public pages only when `owned` is `true` (`ownership_status = verified`). A provider is never returned as an owner.

Breed is `thoroughbred` or `quarter_horse` on claims. Once a claim is verified, the horse's breed text is locked.

## Claim

`POST /api/my-horses/:id/claim` (the lead owner). 10 per hour.

JSON, for a transfer already on Stayblz:

```json
{ "evidence": "transfer", "breed": "quarter_horse", "registry": "AQHA", "registrationNumber": "123" }
```

A registration certificate or bill of sale is the raw file (JPG, PNG, WebP or PDF, up to 10 MB). The same fields go on the query string: `?evidence=registration&breed=thoroughbred&registry=Jockey%20Club&registrationNumber=ABC`.

`breed` is `thoroughbred` or `quarter_horse`. It must match the horse when the horse already says which of those it is.

**201**

```json
{ "claim": { "id": "uuid", "horseId": "uuid", "status": "claimed_pending", "evidence": "transfer", "breed": "quarter_horse", "registry": "AQHA", "registrationNumber": "123", "hasFile": false, "createdAt": "2026-12-12T00:00:00.000Z" } }
```

`status` is `held` when another person has a claim with the same registration number, or the same name, foal year and breed. Neither horse is `owned` until staff verify one.

`POST /api/my-horses/:id/claim/confirm` — the previous owner confirms a transfer. They must lead a different horse with the same registration number, or the same name, foal year and breed. The claimant cannot confirm their own claim. Staff still verify it. **200** `{ "ok": true }`. **403** `{ "error": "The previous owner confirms a transfer." }` or `{ "error": "Only the previous owner of this horse can confirm the transfer." }`.

## Staff

Admin or superadmin.

`GET /api/admin/care/claims?status=claimed_pending` — also `held`, `verified`, `rejected`.

```json
{ "claims": [{ "id": "uuid", "horseId": "uuid", "claimantId": "uuid", "status": "held", "evidence": "registration", "breed": "quarter_horse", "registry": "", "registrationNumber": "QH1", "matchKey": "name:quarter_horse:shared name:2019", "hasFile": true, "transferFrom": null, "createdAt": "2026-12-12T00:00:00.000Z" }] }
```

`POST /api/admin/care/claims/:id`

```json
{ "decision": "verify", "note": "Papers match." }
```

`decision` is `verify` or `reject`.

**200** `{ "claim": { "id": "uuid", "status": "verified", "breed": "quarter_horse" } }`

Verifying one claim rejects the other claims with the same match key. The verified horse's breed is locked.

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
  "defaultPayer": "trainer"
}
```

`providerType` is `trainer`, `vet` or `farrier`. `access` is `view`, `edit_records` or `edit_records_and_bill`. `defaultPayer` is `owner` or `trainer`. Pass `providerId` or an email or phone. An email that already belongs to a member is treated as that member. Nothing is emailed or texted.

**201** for someone already on Stayblz: `link` and `suggestedText` are null. They get a bell alert.

```json
{
  "provider": { "id": "uuid", "providerType": "trainer", "access": "edit_records", "defaultPayer": "trainer", "status": "pending", "canBill": false, "billingEnabled": false, "createdAt": "2026-12-12T00:00:00.000Z" },
  "link": null,
  "suggestedText": null
}
```

For a new person, `link` is `https://stayblz-app.com/care/invite/<token>?ref=<sender id>&utm_source=care&utm_medium=invite&utm_campaign=horse`. Signup already stores `ref` and the UTM fields (the share-card signup). `suggestedText` is a sentence the sender copies into their own phone. The token lasts 14 days.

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

`GET /api/inventory` (stable member, `X-Stayblz-Stable`). Each item is the usual inventory fields plus:

```json
{ "ownerHorseId": "uuid", "owned": false, "ownerClaim": "unverified" }
```

`ownerHorseId` is the owner's horse, or `null` when the barn added the horse itself. `owned` is true only when that horse's claim is `verified`. `ownerClaim` is `unverified`, `claimed_pending`, `held`, `verified`, `rejected`, or `null` when there is no owner horse. The barn shows "Sent by owner" when `ownerHorseId` is set.

## Records

`GET /api/horses/:id/records` — owner, co-owner, or a provider whose access is still open.

`POST /api/horses/:id/records` — not `view` access.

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
