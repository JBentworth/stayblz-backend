# Stallion breeding report

A farm prepares one season's report. Stayblz does not send it. `FEATURE_STALLION_BREEDING_REPORT` is on only when it is `on`. Anything else means these routes answer 404.

Only a registry-documented owner of that stallion, or a staff-approved agent, can open it. Anyone else gets **403** `not_verified`. An agent request stays `pending` until a different staff member approves it.

## Read and save

`GET /api/stallions/:id/breeding-reports?season=2026`

```json
{
  "access": "owner",
  "stallion": { "id": "uuid", "name": "Documented Sire", "breed": "quarter_horse" },
  "seasonYear": 2026,
  "registry": "AQHA",
  "documentKey": "aqha_stallion_breeding_report",
  "form": "STALLION BREEDING REPORT",
  "deadline": "November 30 of the breeding year. June 30 if the stallion stands south of the equator.",
  "deadlineSource": "https://www.aqha.com/-/how-to-file-a-stallion-breeding-report-online",
  "onlineUrl": "https://aqhaservices.aqha.com/members/ownership/stallionBreedingReport",
  "fillable": true,
  "breedingMethods": ["live_cover", "cooled", "frozen"],
  "fees": [{ "label": "Per mare exposed", "amountUsd": 10, "sourceUrl": "https://www.aqha.com/aqha-fees", "verifiedOn": "2026-12-12" }],
  "feeNote": null,
  "submission": { "methods": [], "steps": [], "mailAddress": "AQHA, P.O. Box 200, Amarillo, TX 79168", "email": "sbr@aqha.org" },
  "candidates": [{ "inquiryId": "uuid", "name": "Mare", "registrationNumber": "", "ownerOfRecord": "", "method": "live_cover", "coverStart": null, "coverEnd": null, "included": false }],
  "report": null
}
```

A Thoroughbred uses `registry: "JC"`, `form: "Report of Mares Bred"`, `fillable: false`, and `breedingMethods: ["live_cover"]`. The deadline is August 1, from The Jockey Club rule book. The fee amounts on the Jockey Club document are the ones in the catalog whose `sourceUrl` is the fee schedule. Rule 14 itself says only "the prescribed fee".

`POST /api/stallions/:id/breeding-reports`

```json
{
  "seasonYear": 2026,
  "mares": [
    {
      "name": "Kept Mare",
      "registrationNumber": "111",
      "ownerOfRecord": "Mare Owner",
      "method": "live_cover",
      "confirmed": true,
      "datesConfirmed": true,
      "coverStart": "2026-03-01",
      "coverEnd": "2026-03-02",
      "inquiryId": null
    }
  ]
}
```

A row with `confirmed: false` is left out. Cover dates are stored only when `datesConfirmed` is true. A Thoroughbred row with any method other than `live_cover` is **400** `embryo_not_allowed`.

`POST /api/stallions/:id/breeding-reports/prefill` `{ "seasonYear": 2026 }` returns the AQHA PDF, or `{ "mode": "values", "openLabel": "Open on Jockey Club", "onlineUrl", "values": [{ "label", "value", "source" }] }` for a Thoroughbred.

`POST /api/stallions/:id/breeding-reports/status` uses the document-center statuses. `{ "seasonYear": 2026, "status": "submitted", "method": "email", "submittedOn": "2026-11-01" }`. A method the form does not offer is **422** `method_not_allowed`.

## Agents

`POST /api/stallions/:id/breeding-agents` with a proof file. Response `{ "agent": { "id", "status": "pending" } }`.

`POST /api/stallions/breeding-agents/:id` `{ "decision": "approve" }` or `"revoke"`, staff only, and never the person who asked.

`GET /api/admin/breeding-report-agents?status=pending` is staff only. Anyone else gets **403**. `status` is `pending` (the default), `approved`, or `revoked`.

```json
{
  "agents": [
    {
      "id": "uuid",
      "status": "pending",
      "requestedAt": "2026-12-12T19:00:00.000Z",
      "requester": { "id": "uuid", "name": "Ben Bishop" },
      "stallion": { "id": "uuid", "name": "Unverified Sire" },
      "farm": null,
      "proofUrl": "https://...signed..."
    }
  ]
}
```

`proofUrl` is a short-lived signed link to the proof file, created only after the staff check. It is not a public URL.

## Public

`GET /api/public/stallions/:id/breeding-report?season=2026` returns `{ "exists": true }` or `{ "exists": false }`. No mare list.
