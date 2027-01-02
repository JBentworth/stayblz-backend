# Reproduction spreadsheet import

Owner and manager only. Send `Authorization` and `X-Stayblz-Stable`. The same handlers are mounted at `/api/reproduction/import` and `/api/workspace/reproduction/import`. Preview never writes. Commit matches existing horses by name and creates missing horses only then. Re-running the same sheet does not duplicate pregnancies or horses.

Uses the existing reproduction tables from `202612310001_reproduction` and `202612310006_reproduction_hybrid`. No new migration.

## `POST /api/reproduction/import/preview`

Multipart upload, field `file` (`.csv` or `.xlsx`). Optional fields: `sheet` or `sheetName`, `mapping` (JSON object).

JSON is also accepted for tests and thin clients:

```json
{ "filename": "foaling.csv", "csv": "...", "sheetName": "Sheet1", "mapping": { "dam": "Dam" } }
```

or `{ "filename": "foaling.xlsx", "bodyBase64": "...", "sheetName": "Sheet1" }`.

Response:

```json
{
  "tabs": [{ "name": "Sheet1", "rowCount": 48 }],
  "sheetName": "Sheet1",
  "headerRow": 8,
  "headers": ["Foaling Date", "Dam", "Sire"],
  "mapping": {
    "foalingDate": "Foaling Date",
    "dam": "Dam",
    "sire": "Sire",
    "recipId": "Recip / Mare ID",
    "breedDate": "Breed Date",
    "status": "Status / Pregnancy",
    "sourceGroup": "Source / Group",
    "location": "Location",
    "vetChecks": "Vet Checks / Accreditation Notes",
    "comments": "Comments / Vaccination Details",
    "mareType": "Mare Type"
  },
  "rows": [
    {
      "sheetRow": 9,
      "damName": "Remember Mia Rose",
      "sireName": "Open Me a Corona",
      "sireNameRaw": "Open me a corona",
      "recipId": "573 (#22)",
      "breedDate": "2026-03-14",
      "breedDateRaw": "2026-03-14",
      "foalingDate": "2027-02-19",
      "status": "in_foal",
      "mareType": "recip",
      "carryingName": "573 (#22)",
      "donorName": "Remember Mia Rose",
      "notes": "WY Acc: Submitted",
      "issues": [],
      "damMatch": { "name": "Remember Mia Rose", "horseId": null, "action": "create" },
      "recipMatch": { "name": "573 (#22)", "horseId": null, "action": "create" },
      "carryingMatch": { "name": "573 (#22)", "horseId": null, "action": "create" }
    }
  ],
  "skipped": [],
  "summary": { "dataRows": 40, "dams": 27, "issueRows": 4, "skipped": 0 }
}
```

The client should let the owner pick a tab, then confirm or edit `mapping`. Title and KPI rows above the header are skipped. Blank and junk rows go to `skipped`.

Row `status` is `in_foal`, `open`, `aborted`, `died`, or `unknown`. Sheet values `Pregnant` and `In foal` become `in_foal`.

Issue codes the frontend should show:

| code | meaning |
| --- | --- |
| `invalid_date` | Keep `raw`. Do not guess a date. |
| `ambiguous_horse_name` | Confirm the horse, or skip the row. |
| `missing_horse_name` | Dam or recipient name is missing. |
| `unknown_status` | Status is not In foal / Open / Aborted / Died. |
| `stallion_normalized` | Informational. Import can proceed. |

`damMatch.action` / `carryingMatch.action`: `match`, `create`, `ambiguous`, or `missing`.

## `POST /api/reproduction/import/commit`

```json
{
  "sheetName": "Sheet1",
  "mapping": { "dam": "Dam", "sire": "Sire" },
  "rows": []
}
```

Send the preview rows the owner confirmed. A row with blocking issues is skipped unless that row sets `acceptIssues: true`. Optional `damHorseId`, `recipHorseId`, and `carryingHorseId` pin a match.

Response:

```json
{
  "ok": true,
  "createdHorses": [{ "id": "...", "name": "Remember Mia Rose" }],
  "enrolled": [{ "sheetRow": 9, "pregnancyId": "...", "damHorseId": "...", "carryingHorseId": "...", "deduplicated": false }],
  "skipped": [{ "sheetRow": 24, "reason": "Row still has preview issues." }],
  "deduplicated": 0,
  "createdCount": 32
}
```

Each imported pregnancy stores `[repro-import:<hash>]` in `notes`. A second commit of the same sheet returns those rows with `deduplicated: true`.

Recipient rows (`Mare Type: Recip Mare`) create a pregnancy on the recipient, with the dam as `donorHorseId`. One donor can have several concurrent pregnancies. Primary-mare rows put the pregnancy on the dam.

Vet Checks, WY accreditation, and vaccine comments are stored on the mare notes, pregnancy notes, and a `repro_mare_checks` row.

Statuses: Pregnant → pregnancy `in_foal`; Open → `open`; Aborted and Died → `lost`. Invalid breed dates enroll the mare and skip the pregnancy.

## Errors

| status | code | when |
| --- | --- | --- |
| 401 | | Not signed in |
| 403 | `import_staff_only` | Member, or no `X-Stayblz-Stable` |
| 400 | `import_file` | Missing or unreadable CSV/xlsx |
| 400 | `import_rows` | Commit with no rows |
| 503 | `schema_pending` | Reproduction tables are not applied |
