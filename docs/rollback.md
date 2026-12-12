# Mating check: mares from My horses

`FEATURE_MATING_MARE_INVENTORY` defaults on. Set it to `off` and restart the API. `GET /api/my-horses/mares` then answers 404, and `GET /api/features` reports `matingMareInventory: false`. The mating check goes back to typing a mare in (and saved My mares). No tables or columns were added.

The list returns each horse id once. A mare who is both owned and co-owned is not repeated. That dedupe has no migration. Revert the mares-list squash on `main` and deploy to put the repeated row back.

# Pulling a care-network feature back

Each feature has its own switch. Unset means on. Set the variable to `off` and restart the API. That feature's routes answer 404, and its fields are left out of horse and barn responses. The other features keep working. Nothing is deleted.

`GET /api/features` returns each switch so the website can hide the matching screens. The mating-check inventory switch is listed at the top of this file.

| Feature | Env var | What switches off |
|---|---|---|
| Ownership states | `FEATURE_OWNERSHIP_STATES` | Claims, staff claim decisions, staff breed changes, registry ingest, and the horse fields `registryDocumented`, `owned`, `disclaimer`, and barn `ownerClaim` |
| Transfers | `FEATURE_TRANSFERS` | Starting, confirming, disputing, and settling a transfer, and the staff transfer queue |
| Breed confirmation | `FEATURE_BREED_CONFIRMATION` | Certificate upload, the registry inbox address, inbound registry mail, and the fields `breedConfirmed` and `breedConfirmationNeeded` |
| Registry memberships | `FEATURE_REGISTRY_MEMBERSHIPS` | Saved memberships, member vs non-member filing fees, renewal cost, and the expiry bell |
| Registry filings | `FEATURE_REGISTRY_FILINGS` | The form list, drafts, uploads, and marking a form submitted or confirmed |
| Registry document center | `FEATURE_REGISTRY_DOCUMENT_CENTER` | The breed-scoped document catalog, PDF prefill, filing status, and the private horse document vault |
| Stallion breeding report | `FEATURE_STALLION_BREEDING_REPORT` | Preparing an AQHA stallion breeding report or a Jockey Club Report of Mares Bred, agent approval, and the public exists flag |
| AI markings | `FEATURE_AI_MARKINGS` | Drawing white markings from the four registration photos, confirming them, and stamping them on the AQHA Registration Application |

To take AI markings off without dropping data, set `FEATURE_AI_MARKINGS=off` and restart. `POST /api/my-horses/:id/markings/draw` and `PUT /api/my-horses/:id/markings/confirm` then answer 404. Registration PDFs are filled without a markings stamp. Typed descriptions already confirmed stay in the database.

To remove the markings tables, with Jason's approval, after that flag is off and those routes are no longer deployed: apply `migrations/202612120008_horse_registration_markings.down.sql`. It drops `horse_registration_photos` and `horse_registration_markings` only. It does not delete stored photo files and does not touch `registry_filing_files`. Keep the down file.

To take breeding reports off without dropping data, set `FEATURE_STALLION_BREEDING_REPORT=off` and restart. The stallion report routes and `GET /api/public/stallions/:id/breeding-report` then answer 404.

To remove the breeding-report tables, with Jason's approval, after that flag is off and those routes are no longer deployed: apply `migrations/202612120007_stallion_breeding_reports.down.sql`. It drops `breeding_report_agents` and `breeding_reports` only. Keep the down file. Do not run it while the breeding-report code is still serving.

To take the document center off without dropping data, set `FEATURE_REGISTRY_DOCUMENT_CENTER=off` and restart. `GET /api/my-horses/:id/registry-documents` and `GET /api/my-horses/:id/documents` then answer 404.

To remove the document-center tables, with Jason's approval, after that flag is off and the new routes are no longer deployed: apply `migrations/202612120006_registry_document_center.down.sql`. It drops `registry_document_filings` and `horse_documents` only. It does not touch `owner_horse_papers`. Keep the down file. Do not run it while the document-center code is still serving.

Sending a horse to a trainer, vet, or farrier is not behind one of these switches.

## Switch one feature off

1. On the API host, set that one variable to `off`. Leave the others unset.
2. Restart the API.
3. Check `GET /api/features`. Only that boolean is false.

Example: `FEATURE_TRANSFERS=off`

## Switch everything in this release off

Set all five variables to `off` and restart. The new screens disappear. Horses, barns, and the rest of Stayblz stay as they were.

## Remove the release completely

Do this only with Jason's approval. Care-network migration `202612120005_care_network.sql` is already applied on production. Do not apply it again.

1. Revert the squash commit of this pull request on `main` and deploy that API. The flags are then gone with the code, so do not leave the new routes running against a database that still has the tables, and do not drop the tables while the new code is still running.
2. Apply `migrations/202612120005_care_network.down.sql` to the database. It deletes the `care` alerts, drops the tables this release added, and drops the columns it added on `owner_horses` and `member_horses`. It does not drop or rename columns that existed before this release.
3. Reload the API schema cache (the down file sends that notice).

The forward test suite does not run `*.down.sql`.
