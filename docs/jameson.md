# Jameson product feedback

Jameson is a product-feedback assistant for Stayblz Chat **group** chats. Stayblz Chat does not have Slack-style community channels, and there is no existing Grok on/off pill. Jameson uses the group chat as the channel.

## Who can turn it on

- The person who created the group (`createdBy`)
- A platform admin or superadmin who is in that group
- A platform admin or superadmin from Administration, using the chat id from the address bar (`/messages/<id>` or `/team-messages/<id>`)

`POST /api/messages/:id/jameson` and `POST /api/team-messages/:id/jameson` take `{ "enabled": true|false }`.

## What members see

Thread reads add:

```json
"jameson": { "enabled": true, "canToggle": true, "available": true }
```

When Jameson is on, new text and file messages in that group are copied to `jameson_feedback`. Direct chats cannot turn Jameson on.

Jameson does not post replies in the chat. There is no chat bot identity, and Grok does not reply in Stayblz Chat today.

## Admin review

- `GET /api/admin/jameson/feedback` — newest captured messages
- `GET /api/admin/jameson/channels` — groups with Jameson on
- `POST /api/admin/jameson/channels` — `{ "kind": "personal"|"team", "conversationId": "<uuid>", "enabled": true|false }`

## Product Feedback group

Stayblz cannot seed a public channel. Create a group chat named **Product Feedback**, add the people who should talk there, then turn Jameson on. Groups can have up to 30 people.

## Migration

`migrations/202701070001_jameson_feedback.sql` (down: `.down.sql`) is additive and is not applied by deploy. Apply it by hand with Actions → "Apply Jameson migration". Until it is applied, chat reads omit a working Jameson toggle (`available: false`) and Jameson writes answer `503` `{ "code": "schema_pending" }`.
