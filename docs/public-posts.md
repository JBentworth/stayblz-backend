# Public feed posts

A community post can be opened on the web, and counted when someone shares it, so a link from another network can bring a new member back to Stayblz. Nothing here is visible until the author publishes it outward.

The migration is `migrations/202612120002_public_post_sharing.sql` (Supabase project `sxeienenawvnysnrtgyd`). It is not applied by opening the pull request. It follows `202612120001_formfav_archive.sql` on main. Open PR #45 uses `202612120001_auction_archive.sql`; this file does not reuse that name.

## Who can be seen without signing in

`community_post_is_public` is true only when the author is an active account and either:

- `visibility` is `public`, or
- `shareable` is true and `visibility` is `members`.

Followers-only posts that already exist stay followers-only, and that combination still cannot be marked shareable. New posts do not use that audience: `followers` is saved as `members`, and a new members or public post is shareable even when the client omits `shareable`. A missing post, a post that is not public, and a post by a suspended author all answer **404** `{ "error": "That post isn't available." }`.

Mark it from the signed-in community API:

- `POST /api/community/posts` accepts `shareable` (boolean, default true) and `visibility`: `members` | `followers` | `public`. `followers` is stored as `members`. Omitting `shareable`, or sending `visibility: "public"`, stores `shareable: true`.
- `PATCH /api/community/posts/:id` accepts any of `body`, `visibility`, `shareable`, `stallionId` (`null` clears the stallion). It does not rewrite an existing row's audience unless `visibility` is sent.
- `POST /api/community/horses/:id/share` accepts `shareable` the same way. A followers-only horse can be shared; the post audience is members and the horse stays hidden from non-followers.

The signed-in post object gains `shareable` (boolean) and `stallion` (`{ id, name, breed }` for a **published** stallion, otherwise `null`). `breed` there is the stored code (`thoroughbred`, `quarter_horse`, …). That object is not the public card below.

`stallionId` on create or edit must be a published stallion. Anything else is **400** `{ "error": "Choose a published stallion." }`.

## `GET /api/public/posts/:id`

No sign-in. 300 requests a minute per address, same window as the other public reads. **200:**

```json
{
  "post": {
    "id": "8c1a0c2e-6b4a-4f0e-9c1d-2a4b6d8e0f11",
    "author": {
      "name": "Ann Archer",
      "avatarUrl": "https://stayblz-app.com/api/public/posts/8c1a0c2e-6b4a-4f0e-9c1d-2a4b6d8e0f11/avatar",
      "type": "stable"
    },
    "text": "First start this weekend.",
    "images": [
      {
        "id": "91b2c3d4-e5f6-4789-a012-b3c4d5e6f708",
        "url": "https://stayblz-app.com/api/public/posts/8c1a0c2e-6b4a-4f0e-9c1d-2a4b6d8e0f11/images/91b2c3d4-e5f6-4789-a012-b3c4d5e6f708",
        "width": 800,
        "height": 600
      }
    ],
    "horse": { "id": "11111111-2222-4333-8444-555555555555", "name": "Bold Ruler", "breed": "TB" },
    "stallion": { "id": "66666666-7777-4888-8999-aaaaaaaaaaaa", "name": "Tapit", "breed": "QH" },
    "created_at": "2026-12-12T18:00:00.000Z",
    "counts": { "likes": 3, "comments": 1, "shares": 2 }
  }
}
```

| Field | Values |
| --- | --- |
| `author.name` | First and last name, or `Stayblz member` when the name is blank. No account id. |
| `author.avatarUrl` | Absolute URL, or `null` when they have no picture. |
| `author.type` | `farm` if they own a stallion farm, otherwise `stable` if they own a stable, otherwise `user`. |
| `text` | The post body. |
| `images` | Photos attached to the post, in the author's order. `url` is absolute. Width and height are numbers or `null`. |
| `horse` | `null`, or `{ id, name, breed }` when the horse is visible to every signed-in member (`members`, not followers or private) **and** the breed is Thoroughbred or Quarter Horse. |
| `stallion` | `null`, or `{ id, name, breed }` when the listing is `published` and the breed is Thoroughbred or Quarter Horse. |
| `breed` | `TB` or `QH` only. Any other breed is left off (`horse` / `stallion` is `null`). |
| `created_at` | ISO-8601 timestamp. |
| `counts` | Like, comment, and share totals. Comment text is not included. |

Not in this object: email, author id, stable name, farm phone or email, fees, billing, horse location, trainer, earnings, pedigree, or file paths. Picture responses strip camera metadata (GPS and owner name) before they are sent. A followers-only or private horse linked on an otherwise public post is omitted; the post itself still returns.

`avatarUrl` and each image `url` use the site origin (`AUTH_SITE_URL`, otherwise the first `FRONTEND_URL`). Successful picture responses set `Cross-Origin-Resource-Policy: cross-origin` so a share page can use a plain `<img>`. Any other post, or a file that is not on that post, is **404**.

## `POST /api/public/posts/:id/share`

No sign-in. 30 requests per 10 minutes per address.

```json
{ "network": "facebook" }
```

`network` is one of `facebook`, `instagram`, `x`, `tiktok`, `threads`, `linkedin`, `whatsapp`, `copy`, `other` (lower case after trim).

**200** `{ "ok": true, "shares": 4 }` — `shares` is the new total. Each call counts once.

**400** `{ "error": "Choose where you're sharing this." }` when `network` is missing or not in that list. Nothing is counted.

**404** the same body as the GET when the post is not public. Nothing is counted.

## Signup from a shared link

`POST /api/auth/signup` accepts these optional fields beside the usual name, email, password, and agreements. A bad or unknown value is ignored. Registration still succeeds.

```json
{
  "ref": "8c1a0c2e-6b4a-4f0e-9c1d-2a4b6d8e0f11",
  "utm_source": "facebook",
  "utm_medium": "social",
  "utm_campaign": "post-share"
}
```

`ref` is either the public post id or the sharer's account id. On the new account row (not in the signup response, and not on `GET /api/auth/me`):

| Column | Meaning |
| --- | --- |
| `referral_ref` | That uuid, or null when it was not an active member and not a public post at the moment the account was created. |
| `referral_kind` | `post` or `user`, or null when `referral_ref` is null. |
| `utm_source`, `utm_medium` | Up to 80 characters: letters, digits, `.`, `_`, `~`, `-`. |
| `utm_campaign` | Same characters, up to 120. |

Stored once. A later sign-in does not change them. The account event does not include the ref.
