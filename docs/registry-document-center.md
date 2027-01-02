# Registry Document Center

Stayblz lists the official AQHA and Jockey Club forms for a horse's breed, prefills what it already knows, and keeps the owner's copies. Print-to-mail stays available. When a form lists an AQHA email address, Stayblz can also email the signed PDF to that address.

`FEATURE_REGISTRY_DOCUMENT_CENTER` defaults to on. Set it to `off` and these routes answer 404. See `docs/rollback.md`.

The catalog is `data/registry-catalog.json` (31 AQHA, 21 Jockey Club, verified 2026-12-12). Quarter Horses see only AQHA. Thoroughbreds see only Jockey Club forms, and never an embryo, frozen-semen, or artificial-insemination form. A fee is a published amount with `sourceUrl` and `verifiedOn`, or the screen is told `feeNote: "Check current fee"`. The older filing ids in `data/registry-documents.json` are unchanged.

## List

`GET /api/my-horses/:id/registry-documents` — lead owner and co-owner see the breed's forms, including filing status and tracking numbers. Someone the horse was sent to gets only the papers named on the invite (`papers`), with `groups` empty. Filing status and tracking numbers are left out.

Breed missing:

```json
{ "error": "Set this horse to Quarter Horse or Thoroughbred.", "code": "breed_required" }
```

Otherwise:

```json
{
  "breed": "Quarter Horse",
  "registry": "AQHA",
  "groups": [
    {
      "category": "transfer of ownership",
      "documents": [
        {
          "key": "aqha_transfer_report",
          "title": "TRANSFER REPORT",
          "officialPageUrl": "https://www.aqha.com/transfer",
          "onlineUrl": null,
          "pdfUrl": "https://...",
          "fillable": true,
          "whoSigns": "The recorded owner signs.",
          "notarizationRequired": false,
          "submission": {
            "methods": [
              {
                "type": "mail",
                "to": null,
                "address": "AQHA, P.O. Box 200, Amarillo, TX 79168",
                "notes": "The original Certificate of Registration still has to be mailed with this form.",
                "sourceUrl": "https://www.aqha.com/-/aqha-transfer-faqs",
                "verifiedOn": "2026-12-12",
                "steps": ["Mail to AQHA, P.O. Box 200, Amarillo, TX 79168"]
              }
            ],
            "methodTypes": ["mail"],
            "steps": ["Mail to AQHA, P.O. Box 200, Amarillo, TX 79168"],
            "mailAddress": "AQHA, P.O. Box 200, Amarillo, TX 79168",
            "fax": null,
            "email": null
          },
          "fees": [{ "label": "Transfer", "amountUsd": 40, "memberOrNot": "member", "sourceUrl": "https://www.aqha.com/aqha-fees", "verifiedOn": "2026-12-12" }],
          "feeNote": null,
          "rush": { "amountUsd": 100, "label": "$100 RUSH FEE", "sourceUrl": "https://...", "verifiedOn": "2026-12-12" },
          "cardSurcharge": "Paying by credit card adds a nonrefundable 3% transaction fee.",
          "prefill": { "total": 16, "filled": 4, "missing": ["Buyer address", "Buyer ZIP code"] },
          "filing": null,
          "verifiedOn": "2026-12-12"
        }
      ]
    }
  ]
}
```

`filing` is `{ "status", "method", "submittedOn", "trackingNumber", "updatedAt" }` or null. Status moves `draft` → `downloaded` → `signed_uploaded` → `submitted` → `accepted` or `returned`. `method` may be `email`. `submittedOn` is the date the owner sent it. `trackingNumber` is optional.

`submission.methods` is a list of `{ type, to, address, notes, sourceUrl, verifiedOn, steps, mailto? }`. `type` is `online`, `mail`, or `email`. `mailto` is set only for email, with the subject set to the horse name and the form title, and no body. `methodTypes`, `steps`, `mailAddress`, `fax`, and `email` stay for older clients. An email address is included only when an AQHA page or form names it. A transfer stays mail-only because AQHA requires the original certificate. AQHA did not publish a rule that a scanned signature is enough on every form; the registration page says to email a scanned application.

## Prefill

`POST /api/my-horses/:id/registry-documents/:key/prefill` (owner).

```json
{
  "proposedNames": ["First Choice", "Second Choice"],
  "choices": { "rush": false, "overnight": null, "membership": null },
  "speed": "rush",
  "confirmedDates": [],
  "confirmDate": false,
  "answers": { "owner.phone": "806-555-0100" },
  "owners": [{ "name": "Ann Archer", "memberId": "1234567" }],
  "paymentMethod": "general_account",
  "applySignature": false,
  "breeding": { "mares": [{ "name": "Mare Name", "registrationNumber": "1234567" }] },
  "lease": { "lesseeName": "Lessee", "lesseeMemberId": "555" }
}
```

`proposedNames` may also be a newline-delimited string. `speed: "rush"` is the same as `choices.rush: true`. `paymentMethod` is `card`, `general_account`, or `aqha_account`. Card numbers are written onto the PDF for that request only and are never stored. Card digits go only into the four card-number boxes on the payment row, never into date boxes. `confirmDate` or `fillDate` writes today's date. `answers` override Stayblz values by source key or by the catalog field label the wizard shows. More than one owner can be named. `signaturesRequired` is the number of owner signature lines on that form. Each document also returns `signatureSpots`, `fields` (with `input` and `choices` for checkbox and choice questions), `ownerEmail`, `replyToEmail`, `mailOnly`, and `paymentRequired`.

Owner street, state, and ZIP come from `billing_profiles` (`line1`, `region`, `postal`). Name, email, city, and `phone_e164` come from `accounts`. AQHA ID comes from `registry_memberships`.

A stored fillable PDF comes back as `application/pdf`. It is not flattened. Signature, card, tax, and date boxes stay empty unless the owner asked to date, sign, or pay by card. Rush, overnight, and membership boxes are checked only when `choices` or `speed` says so. AQHA forms without a stored AcroForm PDF, including the International Registration Application, now return a one-page values PDF with an owner signature line so the sign step can finish. Jockey Club forms still return JSON values.

Transfer, Duplicate Certificate, Registration Lease, and Embryo Transfer Enrollment stay mail-only (Embryo can also be filed online). AQHA does not publish an email filing address for those four.

## Saved signature

`GET /api/registry-documents/signature` → `{ "signature": null }` or `{ "signature": { "method": "typed"|"drawn", "typedName", "pngBase64", "updatedAt" } }`

`PUT /api/registry-documents/signature` `{ "method": "typed", "typedName": "Ann Archer" }` or `{ "method": "drawn", "pngBase64": "<png or data URL>" }`

`DELETE /api/registry-documents/signature` → `{ "ok": true, "signature": null }`

Until migration `202612310008_registry_account_signature.sql` is applied, these routes answer **503** `{ "code": "schema_pending" }`. Drawn PNGs may be up to 1.5 MB.

## Email to AQHA

`POST /api/my-horses/:id/registry-documents/:key/email-aqha` uses the same body as prefill. The form must already list an email method. Horse Name Change and other registration filings use `registration@aqha.org` with a 10 MB attachment cap. International Registration Applications use `internationalreg@aqha.org`. `Reply-To` and `CC` are the owner email on the form, or the signed-in account email. The signed PDF is attached, saved on the horse's Registration & papers, and the filing is marked `submitted` / `email`.

Success:

```json
{
  "ok": true,
  "emailedTo": "registration@aqha.org",
  "cc": "ann@example.test",
  "replyTo": "ann@example.test",
  "filename": "aqha_horse_name_change-Bugs_Money_June.pdf",
  "sentAt": "2026-12-26T00:00:00.000Z",
  "savedToHorse": true,
  "savedCopy": { "id": "uuid", "kind": "registration", "label": "Submitted HORSE NAME CHANGE FORM" },
  "originalCertificateRequired": true,
  "originalCertificateHint": "AQHA Rule REG118: for a horse foaled before 2027, send the original Certificate of Registration with this form.",
  "filing": { "status": "submitted", "method": "email" }
}
```

**422** `{ "code": "method_not_allowed" }` when the form has no email address. **422** `{ "code": "signature_required" }` when no signature is saved or sent. **413** `{ "code": "attachment_too_large" }` when a `registration@aqha.org` attachment is over 10 MB. A send failure returns the exact `error` text, `code: "email_failed"`, and `retry: true`.

Print-to-Mail metadata on each AQHA form: `submission.mailUsps` is `AQHA, P.O. Box 200, Amarillo, TX 79168` and `submission.mailOvernight` is `American Quarter Horse Association, 1600 Quarter Horse Dr., Amarillo, TX 79104`. For Horse Name Change and Transfer, `originalCertificateRequired` is true when `foaledYear` is missing or before 2027 (AQHA Rule REG118).

## Returned papers

When AQHA returns processed papers, `POST /api/internal/registry-inbound` can include `documentKey` and `attachments: [{ filename, contentType, content }]` (base64). Stayblz stores each file on `owner_horse_papers` (`kind: registration`) and marks the filing `accepted`.

If the papers come back offline, the owner can upload them:

`POST /api/my-horses/:id/registry-documents/:key/papers?name=returned.pdf` with the JPG, PNG, WebP, or PDF as the raw body.

The existing Registration & papers upload still works: `POST /api/horse-papers/:horse` `{ "kind": "registration", "label": "..." }` then `POST /api/horse-papers/:horse/:paper/file`.

A form without a stored PDF:

```json
{
  "mode": "values",
  "officialUrl": "https://registry.jockeyclub.com",
  "pdfUrl": null,
  "values": [{ "label": "Horse name", "value": "Test Horse", "source": "horse.name" }],
  "missing": ["Buyer address"],
  "submission": { "steps": ["File online at https://registry.jockeyclub.com"] }
}
```

## Status

`POST /api/my-horses/:id/registry-documents/:key/status`

```json
{ "status": "submitted", "method": "mail", "submittedOn": "2026-12-12", "trackingNumber": "9400..." }
```

`method` is `online`, `mail`, `fax`, or `email`, and is required when status is `submitted`. If that form does not offer the method, the response is **422** `{ "code": "method_not_allowed" }`.

## Vault

Other papers live in `horse_documents` and are streamed only after an access check. There is no public URL.

`GET /api/my-horses/:id/documents`

`POST /api/my-horses/:id/documents?type=coggins&title=Coggins%202026&expiresOn=2026-12-20&visibility=owner` with the file as the body. Types: `registration_certificate`, `coggins`, `health_certificate`, `vet_record`, `bill_of_sale`, `lease`, `insurance`, `other`. PDF, JPG, PNG, or HEIC, up to 20 MB. `visibility` is `owner` (default) or `care` (people the horse was sent to).

```json
{
  "document": {
    "id": "uuid",
    "type": "coggins",
    "title": "Coggins 2026",
    "documentOn": null,
    "expiresOn": "2026-12-20",
    "expiring": true,
    "expired": false,
    "notes": "",
    "visibility": "owner",
    "file": { "name": "Coggins 2026.jpg", "type": "image/jpeg", "size": 6 }
  }
}
```

`PATCH /api/my-horses/:id/documents/:doc` `{ "title", "notes", "type", "visibility", "documentOn", "expiresOn" }`.

`DELETE /api/my-horses/:id/documents/:doc` hides it. The row stays.

`GET /api/my-horses/:id/documents/:doc/file` streams the file. `Cache-Control: private, no-store`.
