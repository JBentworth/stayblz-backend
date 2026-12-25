# Global Self-Learning Stayblz AI

One signed-in assistant across Stayblz. Anna still powers Barn Office inside it. Existing `/api/workspace/billing/assistant/*` and Owner Anna routes stay as they are.

These beta routes are free for every signed-in member. They do not check a payment method and they do not answer `billing_unavailable`.

## Routes

All under `/api/ai/assistant`, behind sign-in:

- `POST /chat` `{ message, route?, pathname?, threadId?, conversationId?, history?, pageContext? }`
- `POST /chat/stream` same body as `POST /chat`. Server-sent events for incremental replies.
- `GET /proactive`
- `GET /reminders`
- `POST /reminders`
- `PATCH /reminders/:id`
- `DELETE /reminders/:id`
- `POST /feedback` `{ messageId, rating: "up"|"down", correction? }`
- `POST /actions/:id/confirm` and `POST /actions/:id/cancel` for Anna confirm cards
- `GET /admin/knowledge?status=draft` admin review list
- `PATCH /admin/knowledge/:id` `{ status: "approved"|"rejected"|"draft" }`

Barn Office writes still come back as confirm cards. A second tap cannot send or bill twice.

Race-run questions and reminders (`remind me when Kiss n rose runs`, `when does Kiss n rose run`) look up the stored horse and upcoming entry. The reply quotes a verified track, race date, race number, and post time in America/Denver. If no upcoming entry is listed, the assistant says so and does not invent tomorrow at 9:00 AM. Plain undated to-dos may use tomorrow at 9:00 AM only when that default is labeled as changeable. User-facing copy never mentions assistant tables or migrations.

Chat loads a short signed-in snapshot of the member's profile, horses, stallions, Race Watch names, and unpaid Barn Office invoice count. Queries stay on that member, run together, and stop quickly. Stayblz profiles do not store a personal Equibase account ID. Horses may have `registry` and `registration_number`. Stallions may have `registry` and `registration`. If a requested ID is not saved, the assistant says so in plain English and offers a chip to My horses or the stallion listing. Voice dictation such as `equibase sure ID` is read as Equibase sire ID. Replies never say `in the given data` or similar prompt language.

The assistant also carries a Stayblz App Expert Knowledge Map in `src/lib/globalAssistantKnowledge.ts`. Paths match the website routes: Dashboard and Race Watch, Stayblz Data, horses and registry papers, Barn Office, Stallions, Claim Game, Nominations, Auctions and Marketplace, TV, Community, Chat, and Account. How-to questions get the screen, the steps, and a chip. General racing questions such as `What is an Equibase ID?` or `What is a claiming race?` get a plain explanation plus the Stayblz screen that holds the related work. The assistant does not invent a member's private ID or an unlisted race date.

`POST /api/ai/assistant/chat` uses its own conversational system prompt. It does not prepend Stayblz AI `GUARDRAILS`, including `Use only the facts in the user message`. Everyday questions such as hauling distance, math, horse care, or drafting text are answered from general knowledge. Private Stayblz values still come only from the signed-in snapshot.

Prior turns go to the model as real `{ role, content }` chat messages. History comes from `global_assistant_messages` when that table has rows, otherwise from a bounded in-memory buffer keyed by user and `threadId` / `conversationId` (or `default` when the client sent none), otherwise from a sanitized `history` array on the request. The website currently sends `threadId` and keeps it only after the server returns one. Until the assistant migration is applied, `threadId` stays null, so the in-memory `default` buffer is what keeps a follow-up such as `How many in April every year` on the previous foaling-season turn. The buffer keeps 12 messages, 1,500 characters each, for 2 hours, and at most 500 conversations. Short follow-ups with prior turns go to the model instead of a Stayblz how-to or nomination matcher. No migration. pm2 stays fork mode, 1 instance.

## Streaming chat

`POST /api/ai/assistant/chat` still returns one JSON object and is the fallback for older clients.

`POST /api/ai/assistant/chat/stream` accepts the same JSON body and the same sign-in, rate limit, `threadId` / `conversationId` / `conversation_id`, `route ?? pathname`, voice cleanup, and per-user memory as `POST /chat`. The response headers are:

- `Content-Type: text/event-stream; charset=utf-8`
- `Cache-Control: no-cache, no-transform`
- `Connection: keep-alive`
- `X-Accel-Buffering: no`

Each event is `event: <name>` plus one `data:` JSON line.

| Event | `data` |
| --- | --- |
| `status` | `{ "phase": "thinking" }` at the start of the turn. `{ "phase": "searching", "kind": "race" \| "account" \| "knowledge" \| "billing" }` while a Stayblz lookup runs. |
| `delta` | `{ "text": "<chunk>" }`. Model turns emit reply text as the JSON `reply` field arrives. Matcher, reminder, walkthrough, and fallback turns emit the finished reply once. |
| `done` | The same fields as the JSON `/chat` response, plus `conversationId` (`threadId` when the assistant tables assigned one, otherwise the client conversation id). `done.reply` is the cleaned full reply and is authoritative if it differs from the joined deltas. |
| `error` | `{ "error": "<plain words>", "code": "<code>" }` for a failed turn, including a missing `message`. |

Signed-out calls still answer `401` JSON. Rate-limit answers stay JSON. If the client disconnects, the server aborts the model request and ends the stream. A later `POST /chat` or `POST /chat/stream` on the same process keeps working.

## Learning

A daily job in `src/index.ts` reads the past 24 hours of low-rated, unanswered, or corrected questions and writes `global_assistant_knowledge` rows with `status = 'draft'`. Approved rows are the only learned notes added to later prompts.

## Migration

`migrations/202612300005_global_assistant.sql` adds the five tables. Pair: `migrations/202612300005_global_assistant.down.sql`. Deploy does not apply them. Apply by hand with Actions → "Apply global assistant migration". Until then, chat and Barn Office routing still answer, reminders and proactive return empty arrays with `migrationPending: true`, and the daily job logs once and skips. Chat still keeps the current process's recent turns in memory so a follow-up question can use the previous answer.
