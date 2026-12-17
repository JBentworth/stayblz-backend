# Registry Document Center

Stayblz lists the official AQHA and Jockey Club forms for a horse's breed, prefills what it already knows, and keeps the owner's copies. Stayblz does not send the form to a registry.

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
  "confirmedDates": [],
  "breeding": { "mares": [{ "name": "Mare Name", "registrationNumber": "1234567" }] },
  "lease": { "lesseeName": "Lessee", "lesseeMemberId": "555" }
}
```

A stored fillable PDF comes back as `application/pdf`. It is not flattened. Signature, card, tax, and date boxes stay empty unless `confirmedDates` names a date Stayblz already stored. Rush, overnight, and membership boxes are checked only when `choices` says so.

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
