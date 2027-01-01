# Horse watch groups

Private shared lists for pinhooking and claiming. A member creates a group. Only the owner invites Stayblz members by search, email, or phone, and shares `/watch-groups/join/:token`. Invites go out only when the owner presses Send. Pending invites can be revoked. Invite links stay valid until the owner rotates or revokes them. Members add horses from search or `/h/…`, set a target claim price, leave threaded comments, and talk in a Stayblz Chat group linked to the watch group. That chat holds at most 30 people. Opening that chat never sends a message.

## Reads

`GET /api/watch-groups` and `GET /api/watch-groups/:id` read stored group rows and the last background snapshot (`next_entry`, `sale_hit`). They do not call FormFav, Horse Racing Nation, or a sale company.

## Alerts

`lib/horseWatchAlerts.ts` runs after boot and every 10 minutes. It matches group horses to stored `formfav_entries`, `formfav_races`, `entries_ahead_cards`, last `formfav_starts`, and `auction_catalog_search`. FormFav runner `claim` is an apprentice allowance and is not used as a claiming price.

Each member gets one in-app alert per entry (`notify`, category `watch_groups`). Delivery then uses Web Push, or email when push is not available. The same entry is not sent twice (`horse_watch_group_alert_log` and the notify `ref`).

Highlights:

- entered in a straight claiming race at or below the target price
- moved from optional claiming or allowance into a straight claiming race
- claiming price dropped since the last stored start
- listed in a stored sale catalog (matched by registered name)

## Sale catalogs

Stayblz already stores auction catalog search rows. If a catalog table is missing, sale checks skip and entry alerts still run. There is no live sale-company fetch on this path.

## Migration

`migrations/202701090001_horse_watch_groups.sql` is additive and is not applied by deploy. Apply with Actions → "Apply horse watch groups migration". Until then the routes answer `503` `schema_pending`. The workflow copies the SQL runner into the deploy user's home directory, then deletes that archive and its work directory.

`FEATURE_HORSE_WATCH_GROUPS=off` hides the feature.

`migrations/202701090008_watch_group_invite_chat.sql` adds invite phone numbers and the linked chat conversation id. It is additive, has a down file, and is not applied by deploy. Do not apply it until the owner says yes. Until then, phone invites for people without a Stayblz account still return the group join link.
