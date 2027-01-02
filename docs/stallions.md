# Stayblz Stallions

Boss's brief: "a stallion showcase feature where people can list their stallions and people can inquire about breeding
to their stallions", "something like BloodHorse or Stallion eSearch", "enter the horse information and use AI to enhance
the profile". Built 2026-11-22 (local, not released yet). Migration: `migrations/202611220001_stallions.sql`.

## What it does

| Who | Where | What |
| --- | --- | --- |
| Anyone (no login) | `/stallions` | Directory: search (name, farm, town, sire), filters (breed, region, fee range, private fees, bookings, method, sire, ancestor in pedigree, has video, has runners in our data, saved), sorts (most saved = default, newest, fee, runners in our data, newest to stud, name). Featured first. |
| Anyone | `/stallions/:id` | Stallion page: gallery (viewer always closes: Close button, Escape, tap outside, phone Back), fee + terms + booking fee, availability, methods, where he stands, pedigree chart (4 gens), owner's race record + his record in Stayblz data, **offspring in Stayblz racing data**, genetics, fertility, documents, share. |
| Anyone | `/stallions/compare?ids=` | Up to 3 side by side (tray kept in this browser). |
| Anyone | `/stallions/mating` | Mating check: one stallion (`?stallion=`) in full, or the mare against every stallion. |
| Signed in | Save, Ask about a breeding | Request → owner's Stayblz Chat (stallion card under the message) + tracked request. |
| Signed in | `/stallions/manage`, `/manage/new`, `/manage/:id` | Owner: list/edit (draft or publish), views per day (30 days), saves, requests, feature (Billing). |
| Signed in | `/stallions/requests` | Received (status New/Talking/Booked/Declined/Closed + private note) and Sent (breeder sees the status, never the note). |
| Signed in | `/stallions/mares` | Saved mares (pedigree 3 gens + genetics) for checks and requests. |
| Admin+ | Stallion page | Hide (with a reason the owner sees; owner can't republish) / unhide, remove. Audited `stallion.*` in `account_events`. |

## Data honesty rules (keep them)

- Owner-entered facts (fee, record, highlights, genetics, fertility) are labelled "From the owner" / "as the owner states".
- Offspring, crosses and the linked record are **computed** from `racing_horses` + published official results
  (`racing_runners`) + feed history (`racing_horse_history`), and only for horses on public racing pages
  (`racing_horse_public`), so draft/unlicensed data (scraped Equibase files) never shows up, not even as a count.
- Offspring are matched by sire name (`stallion_key()`: lower case, single spaces, no "(IRE)" suffix). Two different
  horses with the same name would be merged; rare, but don't present it as certain identity.
- No ratings, nick grades or value predictions. The mating check is arithmetic: Wright's coefficient over the names
  given (missing names count as unrelated, so it's a floor), shared ancestors with generation notation, and
  single-gene inheritance for genetic tests. Coverage today: GB/IRE/FR/HK (no US/Canada yet) — `DATA_COVERAGE` in
  `components/stallions/OffspringPanel.tsx` says so on the page; update it when US data arrives.
- Thoroughbreds: live cover only (registry rule) — enforced in the API and the form.

## Code map

Backend: `routes/stallionsPublic.ts` (`/api/public/stallions`, optionalAuth), `routes/stallions.ts` (`/api/stallions`,
signed in), `routes/stallionFiles.ts` (uploads + media; same storage as Marketplace files: R2 when `R2_*` is set,
else the private Supabase bucket `marketplace-media`, keys under `stallions/<owner>/`), `lib/stallionInput.ts`,
`lib/stallionPedigree.ts` + `lib/stallionGenetics.ts` (pure, `tests/stallion_pedigree.test.cjs`),
`lib/stallionMating.ts`, `lib/stallionWriter.ts`, `lib/stallionFarms.ts`, `lib/stallionImport.ts`,
`lib/stallionPhotoRehost.ts` (optional copy into the `stallion-photos` bucket).
Unclaimed listings, claims and import: `routes/stallionUnclaimed.ts`. SQL functions: `stallions_search`, `stallions_facets`,
`stallion_profile`, `stallions_mine`, `stallion_offspring`, `stallion_cross`, `stallion_cross_counts`,
`stallion_known_parents` (pedigree auto-fill), `stallion_racing_lookup`, `stallion_inquiry`, `stallion_requests`,
`stallion_seen`. Tests: `tests/stallions.test.cjs`, `tests/stallion_unclaimed.test.cjs`, `tests/stallion_photo_rehost.test.cjs`.

Frontend: `pages/Stallions.tsx` (lazy; signed-out = public header) → `components/stallions/*`; reuses the Marketplace
`MediaManager`/`DocumentManager` with `STALLION_MEDIA`; chat card = `ListingMessageCard` with `listing.kind = "stallion"`.
Spec: `tests/stallions.spec.ts`.

## Billing

- Products `stallion_feature_7` ($9.99) and `stallion_feature_30` ($29.99), effect `stallion_feature` (prices are
  placeholders matching Marketplace featuring; change them in Admin → Billing).
- Plan `stallion_showcase` ($25/month, feature `stallions.list`) stays **draft**. Listing is open to everyone until a
  superadmin makes that plan active **and** turns paywalls on; then owners need the plan (staff always can).

## Setup still needed for production

1. ~~Apply `202611220001_stallions.sql`~~ (applied with the v0.23 release, 2026-11-22).
2. Optional "Write a draft for me": `ANTHROPIC_API_KEY` on the EC2 `.env` (model `claude-haiku-5-5`, well under a cent
   per draft; override with `STALLION_AI_MODEL`, e.g. `claude-opus-5-5` at about 2 cents). There's no usable free AI:
   Gemini's free tier allows only about 20 requests a day on its better models and Google may use the text, and
   Chrome's on-device AI only runs on strong desktop computers, not on phones. Without the key the form shows an
   "Under work" line instead of the button.
   Drafts use only the form's facts + Stayblz data; the owner edits before saving. 10 drafts per person per hour.
3. Photos/videos go to Supabase Storage until EC2 has `R2_*` (videos up to 50 MB there).
4. Boss decides: featuring prices (`stallion_feature_7` $9.99, `stallion_feature_30` $29.99 — placeholders copied from
   Marketplace featuring; Billing admin → Offers) and whether the $25/month Stallion Showcase plan goes on sale
   (draft = listing is free).
5. When US data arrives: update `DATA_COVERAGE` (frontend OffspringPanel.tsx) and the directory's "Under work" line
   (`components/stallions/UnderWork.tsx`).

## Unclaimed listings (farms that are not on Stayblz yet)

Migration `migrations/202612110003_unclaimed_stallions.sql`. A farm is one record shared by every stallion who stands
there. Stayblz (an admin) can publish horses from a farm's public roster without pretending a person owns them.
Claimed listings already in the database are unchanged: the owner, the ownership attestation, and breeding-request
chats stay as they are.

**Breeding requests.** On a claimed listing, a request still opens the owner's Stayblz Chat. On an unclaimed listing
the request is stored with status `held` and is not sent to the admin who posted it. The response includes the farm's
phone, email and website so the mare owner can contact the farm directly. When a claim is approved, held requests
become `new` on the new owner's request board and later requests go to their chat.

**Claims.** One pending farm claim at a time. It covers every unclaimed stallion at that farm. A pending claim on a
single stallion blocks a farm claim until an admin resolves it, and the other way round. Approval sets the farm's
owner and transfers only horses that are still unclaimed. A horse the farm has already edited is never overwritten by
a later import.

**Foaling year.** Listings may now record a year from 1900 (public rosters include older stallions). The previous
form limit was 1980.

### Public fields (directory card and stallion page)

Every stallion object from `GET /api/public/stallions`, `GET /api/public/stallions/:id`, compare, and mating matches
includes:

| Field | Type | Meaning |
| --- | --- | --- |
| `unclaimed` | boolean | `true` when no Stayblz user owns the listing. |
| `listedBy` | `"stayblz"` or `"owner"` | Badge: "Listed by Stayblz" when `stayblz`. |
| `ownerName` | string | Empty when unclaimed. Never an account id. |
| `claimPending` | boolean | A claim is waiting for an admin. |
| `farm` | string | Farm name, as before. |
| `farmContact` | object | `{ id, name, phone, email, website, location, region, claimed }`. `id` is null when the listing has no farm record. `claimed` is whether the farm itself has an owner. |
| `source` | string | Where the public facts came from. May be empty. |
| `sourceUrl` | string | Link for that source. May be empty. |
| `sourceUpdatedAt` | string or null | When those source facts were last applied. |
| `updatedAt` | string | When the listing row last changed. |

The stallion page (`GET /api/public/stallions/:id`) also has `claim`:

```json
{ "pending": false, "mine": null }
```

`mine` is the signed-in viewer's own claim, or null: `{ id, status, scope, createdAt }` with `scope` `"farm"` or
`"stallion"` and `status` `pending`, `approved`, `rejected`, or `withdrawn`.

`GET /api/public/stallions/farms/:id?page=` returns `{ farm }` with the same contact fields, `listedBy`, `canEdit`,
`claimPending`, `unclaimedStallions` (published only), `mine`, and a page of published stallions (`total`, `page`,
`more`, 60 a page).

### Signed-in routes

Roles: **member** is any signed-in account. **admin** is admin or superadmin. Guests get 401.

| Method and path | Who | Body | Result |
| --- | --- | --- | --- |
| `POST /api/stallions` | member | Same form as before, plus optional `farmPhone`, `farmEmail`, `farmWebsite`, `source`, `sourceUrl`. `confirm: true` is still required. | 201 `{ stallion }`. A farm name links a platform farm when one already exists (contact stays read-only until they claim it) or creates a farm this member owns. |
| `POST /api/stallions/unclaimed` | admin | Same stallion form. `attestPublic: true` instead of `confirm`. Farm name required. Optional contact, `source`, `sourceUrl`, `publish`. | 201. No owner. If that farm was already claimed, the new horse is given to the farm's owner. |
| `GET /api/stallions/unclaimed?q=&page=` | admin | | Drafts and hidden unclaimed listings, 50 a page. |
| `PATCH /api/stallions/:id` | owner of a claimed listing, or admin if it is unclaimed | Same form. Owner sends `confirm: true`. Admin sends `attestPublic: true`. | Owners cannot edit someone else's claimed listing. |
| `POST /api/stallions/import` | admin | See the file format below. Optional `rehostPhotos` and `overrideStoredPhotos`. Body limit 8 MB, up to 8,000 rows. | 200 summary. Writes in batches of 200. |
| `POST /api/stallions/farms/:id/claim` | member | Claim body below. | 201 `{ claim }`. Claims the farm and every unclaimed stallion there. |
| `POST /api/stallions/:id/claim` | member | Claim body. `scope: "stallion"` claims only that horse. Omitted scope claims the farm when the horse has one. | 201 `{ claim }`. |
| `GET /api/stallions/claims?status=` | admin | `status` is `pending` (default), `approved`, `rejected`, or `withdrawn`. Up to 200. | `{ status, claims }`. |
| `GET /api/stallions/claims/mine` | member | | `{ claims }` for this account. |
| `POST /api/stallions/claims/:id/decide` | admin | `{ decision: "approve" or "reject", note }`. Reject needs a note of at least 3 characters. | `{ claim, stallionCount, requestCount }`. |
| `POST /api/stallions/claims/:id/withdraw` | the claimant | | `{ ok: true }` while the claim is pending. |
| `GET /api/stallions/farms/:id` | member | | Same farm page as the public route, with `canEdit` for the owner or an admin. |
| `PATCH /api/stallions/farms/:id` | farm owner, or admin | `{ phone, email, website, location }`. An admin may also send `name` while the farm is unclaimed. Omitted contact fields stay as they are. | `{ farm }`. |
| `POST /api/stallions/:id/request` | member | Unchanged. | Claimed: `{ requestId, conversationId, held: false }`. Unclaimed: `{ requestId, conversationId: null, held: true, farm, notice }`. A retry with the same `clientId` returns the same request. |

Claim body:

```json
{
  "confirm": true,
  "contactName": "Bree Breeder",
  "roleAtFarm": "Farm manager",
  "phone": "405-555-0177",
  "email": "bree@farm.example",
  "website": "https://farm.example",
  "evidence": "How Stayblz can confirm this person represents the farm.",
  "note": ""
}
```

`confirm` is required. At least one of `phone`, `email`, or `evidence` is required. Phone is 7–15 digits. Email is a
normal address. Website is http(s); a bare domain is stored with `https://`.

Claim conflicts use 409 and `code`: `farm_claim_pending`, `stallion_claim_pending`, `stallion_claims_pending`,
`claim_pending`, `already_owner`, `already_claimed`, `not_unclaimed`, `claim_not_pending`.

The 50-stallion cap counts listings the person created. Horses received by a claim do not count toward it.

### Bulk import file

`POST /api/stallions/import` with JSON:

```json
{
  "attestPublic": true,
  "source": "Lazy E roster",
  "sourceUrl": "https://example.com/stallions",
  "rehostPhotos": false,
  "overrideStoredPhotos": false,
  "csv": "name,breed,...\n"
}
```

or `"rows": [ { "name": "Easy Jet", "breed": "quarter_horse", ... } ]`. The client reads the file and posts it; this
is not a multipart upload. `attestPublic: true` is the admin confirming the rows come from public farm information.
`source` and `sourceUrl` apply to rows that don't set their own. Up to 8,000 rows and 8 MB. Larger files are split
and posted again: the second run updates the same horses.

`rehostPhotos` and `overrideStoredPhotos` are optional. Each one is on only when the JSON value is exactly `true`.
A string, a number, or a missing field leaves that option off. They are not file columns. Admin and superadmin only,
the same guard as the rest of this route. The website import page
(`stayblz-frontend` `src/components/stallions/ImportAdmin.tsx`, route `/stallions/admin/import`) does not send them
yet. Until that page has the two switches, post the JSON body with the booleans set.

- `rehostPhotos` downloads each row's `photo_url` and stores the file in the public bucket `stallion-photos`, then
  writes that public URL into `photo_url`. `photo_credit`, `photo_license_url`, `photo_page_url` and `photo_source`
  are still saved with it. Downloads run three at a time. Each one uses the user agent `StayblzStallionImport/1.0`,
  waits at most 15 seconds, and stops at 10 MB. The response content type has to be `image/*`. `sharp` is not
  installed, so the bytes are stored as fetched (no resize, no JPEG or WebP re-encode). The object path is
  `stallion-photos/<stallionId>/<sha1 of the source url>.<ext>`.
- `overrideStoredPhotos` writes those photo columns from the API instead of `stallion_apply_import_photos`, so a
  `photo_url` that already points at `stallion-photos` can be replaced. With `rehostPhotos` it is replaced by the
  new bucket URL. Without it, it is replaced by the link in the file.

A photo file the owner uploaded is never replaced, and a claimed stallion is still skipped. A failed download does
not change the photo already stored. A full file can take a long time (three downloads at once, up to 15 seconds
each). Split it. The website's import call gives up after 180 seconds; posting the same file again is safe.

Response:

```json
{
  "format": "csv",
  "batches": 1,
  "rows": 44,
  "created": 40,
  "createdAssigned": 0,
  "updated": 2,
  "updatedAssigned": 0,
  "assigned": 0,
  "skippedClaimed": 1,
  "duplicates": 0,
  "errors": 1,
  "rehosted": 0,
  "failed": 0,
  "skipped_owner_photo": 0,
  "kept": 0,
  "results": [{ "row": 5, "status": "error", "message": "Add the farm where he stands." }]
}
```

`createdAssigned` / `updatedAssigned` means the farm already has an owner, so the horse was given to them instead of
left unclaimed. `skippedClaimed` means the horse is already claimed and the row was not written. `duplicates` means
the same horse appears twice in this file; the first row is kept. `rehosted` is photos copied into `stallion-photos`.
`failed` is photos that were not copied; that row's `photo` is `"failed"` and `photoReason` says why (`not an image`,
`too large`, `timed out`, `download failed`, `upload failed`). `skipped_owner_photo` is an owner-uploaded photo left
as it is. `kept` is a photo already on `stallion-photos` left as it is because `overrideStoredPhotos` was off.
A row that had a photo also has `photo`: `rehosted`, `failed`, `skipped_owner_photo`, `kept`, or `set` (the link was
stored and not copied). Row numbers are 1-based in a JSON `rows` array.
In a CSV the header is row 1 and the first horse is row 2. A bad row does not stop the others. If the import stops
mid-file the response is 503 `import_failed`; posting the same file again is safe.

Matching, in order: breed + registration number (the registry is used only when both sides have one and they differ,
in which case it is not the same horse), otherwise breed + name + foaling year. A row needs a registration number or
a foaling year. Two different Stayblz horses matching one row is an error and nothing is written. A claimed horse is
never updated. Re-import does not unpublish a listing. A hidden listing stays hidden. An empty phone, email, or
website cell does not wipe a value already on an unclaimed farm. A claimed farm's contact is not changed by import.

Columns (CSV header or JSON field). Spaces and capitals don't matter. `farm_phone` and `farmPhone` are the same.

| Column | Required | Notes |
| --- | --- | --- |
| `name` | yes | Up to 60 characters. |
| `breed` | yes | `thoroughbred` or `quarter_horse` (also TB, QH, "Quarter Horse", "Thoroughbred"), or `standardbred`, `arabian`, `paint`, `appaloosa`, `warmblood`, `other`. |
| `farm` | yes | Farm name. Same name + region is one farm. |
| `location` | yes | Town, at least 2 characters. |
| `region` | yes | `US-OK`, `CA-ON`, `GB`, a state or province name (`Oklahoma`), or a US/Canada abbreviation (`OK` → `US-OK`). `CA` alone is Canada; California is `US-CA` or `California`. |
| `foaled` | one of foaled or registration | Year from 1900. Also `foaled_year`, `yob`. |
| `registration` | one of foaled or registration | Registry number. Also `reg`. |
| `registry` | no | Used to tell two breeds' numbers apart when both sides have a registry. |
| `farm_phone`, `farm_email`, `farm_website` | no | Shared by every horse at that farm. |
| `fee` | no | Whole dollars. Blank means a private fee. `fee_currency` defaults to USD. `fee_terms`: `live_foal` (default), `return_privilege`, `no_guarantee`, `other`. |
| `season_year` | no | Defaults to the current year. |
| `methods` | no | `live_cover` (default), `cooled`, `frozen`, separated by `\|`, `;`, or `,`. Thoroughbreds are live cover only. |
| `sire`, `dam`, `dam_sire` | no | Three generations: `sire_sire`, `sire_dam`, `dam_dam`, `sire_sire_sire`, `sire_sire_dam`, `sire_dam_sire`, `sire_dam_dam`, `dam_sire_sire` (the dam's sire's sire), `dam_sire_dam`, `dam_dam_sire`, `dam_dam_dam`. The short paths (`ss`, `dss`, `dds`, …) still work. Fourth generation uses the same pattern (`sire_sire_sire_sire`, …) or `pedigree_json` (30 names). `pedigree_json` wins when a column disagrees. Sire and dam are required to publish. |
| `color`, `country`, `height_in`, `description`, `first_season`, `availability`, `highlights` | no | Highlights separated by `\|`. Availability: `open`, `limited`, `full`, `private`, `closed`. |
| `source`, `source_url` | no | Overrides the file-level source for this row. |
| `photo_url` | no | https URL. A file extension is not required (farm CDNs often omit one). Stored as a link unless `rehostPhotos` is true, which copies it into `stallion-photos`. A blank cell leaves the photo already stored. |
| `photo_credit` | no | Who took the picture, up to 200 characters. |
| `photo_license_url` | no | https link to the licence. |
| `photo_page_url` | no | https link to the page the picture came from. |
| `photo_source` | with `photo_url` | `wikimedia` or `farm`. |
| `publish` | no | `yes` or `no`. Default is yes when sire and dam are present. |
| `inquiries_open` | no | `yes` (default) or `no`. |
| `best_speed_figure`, `race_record_source_url`, `pedigree_source_url`, `record_as_of` | no | Speed figure is text (`Beyer 103 (farm page)`). Source links are https. `record_as_of` is `YYYY-MM-DD`. A blank cell leaves the stored value. |
| `progeny_stakes_winners`, `progeny_graded_stakes_winners`, `progeny_g1_winners`, `progeny_earnings_usd`, `progeny_note`, `genetics_note` | no | Counts and whole-dollar progeny earnings. Notes up to 300 characters. |
| `video_urls`, `brochure_url` | no | Up to 8 https video links, separated by `\|`. Brochure is one https link. Uploaded videos stay in `stallion_files`. |
| `farm_facebook`, `farm_instagram`, `farm_x`, `farm_youtube` | no | https links stored on the farm, shared by its horses. An `http://` link is saved as `https://`. A blank cell does not clear one. |

### Cover photo

Migration `migrations/202612110004_stallion_photos.sql` (apply after the unclaimed-listings migration). With both
import flags off, the picture is not copied onto Stayblz storage. `rehostPhotos: true` copies it into the public
bucket `stallion-photos` so the page can load it under the site content-security policy.

List (`GET /api/public/stallions`), detail (`GET /api/public/stallions/:id`) and compare
(`GET /api/public/stallions/compare`) each stallion includes:

```json
"photo": {
  "url": "https://upload.wikimedia.org/wikipedia/commons/a/ab/Horse.jpg",
  "credit": "Jane Photographer",
  "licenseUrl": "https://creativecommons.org/licenses/by-sa/4.0/",
  "pageUrl": "https://commons.wikimedia.org/wiki/File:Horse.jpg",
  "source": "wikimedia"
}
```

`photo` is `null` when the listing has no external image, and also when the stallion's owner has uploaded their own
photo (that file stays the cover: `cover` and, on the directory, `photoUrl`). `credit`, `licenseUrl` and `pageUrl`
are `null` when that part was left blank. `source` is `"wikimedia"` or `"farm"`.

A re-import updates the photo only while the listing is unclaimed. A blank `photo_url` does not remove one. A photo
file the owner uploaded is never replaced, including when `rehostPhotos` or `overrideStoredPhotos` is on. A picture
already copied onto the public `stallion-photos` bucket is not replaced by a later farm or Wikimedia link unless
`overrideStoredPhotos` is exactly `true`. Admins can set the same fields on an unclaimed listing with
`PATCH /api/stallions/:id` (`photoUrl`, `photoCredit`, `photoLicenseUrl`, `photoPageUrl`, `photoSource`). Sending
`photoUrl: ""` clears it. The same fields are accepted on `POST /api/stallions/unclaimed`.

## Directory coverage and the BloodHorse / Stallion e-Search block

Live published counts come from `GET /api/public/stallions` (page size 24). On 2026-12-24 that directory had 336 published stallions: 196 Thoroughbred and 140 Quarter Horse. 333 were unclaimed farm-roster listings. Three were claimed owner listings.

The public BloodHorse Stallion Register search heading on the same day said 1,211 stallions. Stallion e-Search does not print a total on its first stallion page.

Those two directories are not crawled. BloodHorse Terms of Use forbid using a robot, spider, or other automatic device, or a manual process, to copy or scrape the site without express written permission. Stallion e-Search Terms of Use require manual access and forbid storing directory content for other than personal use without written permission. `robots.txt` allowing a path does not override those terms.

`npm run stallions:sync -- --counts` reads only the public Stayblz directory. `--file roster.json` compares a local permissioned roster and reports rows that would be inserted, updated, or skipped because the listing is claimed. The script refuses `--yes` and refuses a file whose source URL is BloodHorse or Stallion e-Search. It does not write to the database. After a roster is approved, an admin posts it to `POST /api/stallions/import`. Re-posting the same file updates unclaimed horses. `source_updated_at` is the last sync time.

Stud fees taken from a farm page must come from that stallion's own stud-fee field (`lib/stallionStudFee.ts`). A related-stallion carousel, purse, earnings figure, deposit, or the first `$` amount on the page is never a fee. If the fee cannot be matched to that horse, the listing stays private (`null`, contact farm). `npm run stallions:fees` re-reads source pages and reports keep / correct / null. It does not write. Apply `migrations/202612310009_stallion_stud_fee_accuracy.sql` by hand after review. Hermetic fixture tests live in `tests/stallion_stud_fee.test.cjs` and `tests/fixtures/stallion-fees/`. GitHub Actions runs them on every pull request in `checks.yml` and `stallion-stud-fee.yml`.

## Not done yet

US/Canada offspring (needs US data), booking contracts/deposits through Billing, stallion season auctions,
progeny sales data / yearling values, alerts when a saved stallion changes his fee, link previews (OG tags) for
shared pages (the SPA can't set them per page).
