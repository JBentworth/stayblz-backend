# Global Self-Learning Stayblz AI

One signed-in assistant across Stayblz. Anna still powers Barn Office inside it. Existing `/api/workspace/billing/assistant/*` and Owner Anna routes stay as they are.

These beta routes are free for every signed-in member. They do not check a payment method and they do not answer `billing_unavailable`.

## Routes

All under `/api/ai/assistant`, behind sign-in:

- `POST /chat` `{ message, route?, pathname?, threadId?, conversationId?, history?, pageContext?, attachments?, liveVision?, voiceMode? }`
- `POST /chat/stream` same body as `POST /chat`. Server-sent events for incremental replies.
- `POST /speech` `{ text }` returns natural US English audio. Signed-in, rate-limited, 1,500 characters after Markdown is stripped.
- `POST /confirm` `{ id }` or `{ actionId }` runs a pending customer or Barn Office confirm card.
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

Chat reads `stableId` from the body, query, `X-Stayblz-Stable`, or `pageContext.stableId`. Membership is still checked, so each barn sees only its own billing rows. If no stable was sent and the member owns or manages exactly one barn, that barn is used. Two or more barns still ask the member to pick. Confirm and cancel of a Barn Office card resolve the barn from the action token when the website omits the stable, then still check membership. Read-only billing questions such as who owes money, the barn balance, or setup status send that barn's live summary to the configured chat model. If the model is missing or times out, Anna answers from the same live numbers. `POST /speech` uses `GEMINI_API_KEY` (`gemini-2.5-flash-preview-tts`, voice `Aoede`), then `OPENAI_API_KEY` (`gpt-4o-mini-tts`, then `tts-1`), then `XAI_API_KEY` or an xAI `STAYBLZ_AI_API_KEY` (`POST /v1/tts`, voice `eve`). After chat moved to Gemini, a leftover xAI `STAYBLZ_AI_API_KEY` is still used for speech even when `STAYBLZ_AI_BASE_URL` is the Gemini host. Gemini PCM is wrapped as WAV. A missing key or a failed TTS call answers `503` `speech_unavailable`. Chat turns are metered as `global_assistant` when the usage-log check allows that feature, and each chat reply includes `usage.remaining`.

Race-run questions and reminders (`remind me when Kiss n rose runs`, `when does Kiss n rose run`) look up the stored horse and upcoming entry. The reply quotes a verified track, race date, race number, and post time in America/Denver. If no upcoming entry is listed, the assistant says so and does not invent tomorrow at 9:00 AM. Plain undated to-dos may use tomorrow at 9:00 AM only when that default is labeled as changeable. User-facing copy never mentions assistant tables or migrations.

Chat loads a short signed-in snapshot of the member's profile, horses, stallions, Race Watch names, and unpaid Barn Office invoice count. Queries stay on that member, run together, and stop quickly. Stayblz profiles do not store a personal Equibase account ID. Horses may have `registry` and `registration_number`. Stallions may have `registry` and `registration`. If a requested ID is not saved, the assistant says so in plain English and names the Stayblz screen that holds it. Voice dictation such as `equibase sure ID` is read as Equibase sire ID. Replies never say `in the given data` or similar prompt language. Navigation chips and `navigateTo` stay empty unless the member asked to open, go to, or navigate to a page.

The assistant also carries a Stayblz App Expert Knowledge Map in `src/lib/globalAssistantKnowledge.ts`. Paths match the website routes: Dashboard and Race Watch, Stayblz Data, horses and registry papers, Barn Office, Stallions, Claim Game, Nominations, Auctions and Marketplace, TV, Community, Chat, and Account. How-to questions get the screen and the steps. General racing questions such as `What is an Equibase ID?` or `What is a claiming race?` get a plain explanation plus the Stayblz screen that holds the related work. Open-ended questions such as breeding timing go to the model, not a short canned Stallions how-to. The assistant does not invent a member's private ID or an unlisted race date.

`POST /api/ai/assistant/chat` uses its own conversational system prompt. It does not prepend Stayblz AI `GUARDRAILS`, including `Use only the facts in the user message`. Everyday questions such as hauling distance, math, horse care, breeding timing, training, nutrition, racing strategy, or drafting text get a thorough Markdown answer with `##` / `###` headings, bullets, bold lead-ins, and a helpful follow-up. The assistant answers the latest message first, including `I can't hear you`, and does not repeat the current page unless the member asked about that page. Breeding and nicking questions get expert advice first, without telling the member to add the horse before answering. `/chat` and `/chat/stream` use that same written prompt and a 4096-token budget. `liveVision: true` and `voiceMode: true` stay at 2 to 4 spoken sentences without Markdown symbols. Private Stayblz values still come only from the signed-in snapshot.

When a chat model is configured, how-to and general questions go to that model. Named stallion, stud-fee, pedigree, and racing questions never take a static Stallion Directory FAQ shortcut. Before the model call, Stayblz looks up published Stallion Directory rows, named horses, upcoming entries, weekend stakes when the race index is warm, Claim Game rows, and the selected barn. `/chat/stream` emits `thinking` immediately, caps lookup pre-work, and always finishes with a non-empty `done` or `error` event.

Chat stays on the current xAI or OpenAI-compatible model until `STAYBLZ_AI_PROVIDER=gemini`, `STAYBLZ_AI_MODEL` starts with `gemini-`, or `STAYBLZ_AI_BASE_URL` is `generativelanguage.googleapis.com`. Gemini Flash is the default baseline. Flash-Lite is only for trivial navigation and reminders. Google Search turns on for racing, pedigree, stud-fee, entry, and other current-fact questions. Pro is used for hip, pedigree, photo, and claiming-strategy analysis. After this code is deployed, Jason can switch live chat with Actions → "Turn on Stayblz AI Gemini chat" or Actions → "Update server env" with `stayblz_ai_provider=gemini`, `stayblz_ai_model=gemini-3.8-flash`, and `stayblz_ai_web_search=on`.

Loop 1 leaves `stayblzAiEngine` workflows and Barn Office / Anna on their current providers. They can move to the same Flash helper in Loop 2: `geminiFlashConnection()` and `callGeminiFlash()` in `src/lib/stayblzAiGeminiChat.ts`.

Optional `attachments` are up to 3 JPEG, PNG, or WebP photos, 4 MB each, as `data:image/...;base64,...`. Photo turns go to a vision-capable model for the configured provider. A customer can ask Stayblz AI to list horses, clients, invoices, reminders, and race cards, set or finish a reminder, add a barn horse, register a horse, or draft a Barn Office invoice. List shortcuts run only on explicit inventory asks such as `list my horses`, `show my horses`, or `what horses do I have`. Advice questions such as `What stallion should I breed my Tapit mare to?` go to the model. An explicit horse list summarizes repeated unnamed `Pending` rows as `+ 7 pending horses`. Reads run immediately. Plain reminder writes, horse writes, and invoice writes return a `pendingAction` card and run only after `POST /api/ai/assistant/confirm`. If the member has more than one barn and did not name one, the reply includes `choices: [{ label, prompt, barnId }]` so the website can offer one-tap barn pills. Confirming or canceling writes `status: "confirmed"` or `"canceled"` onto that saved assistant message payload, so a second confirm after a restart returns the already-completed result and does not add a duplicate horse or invoice. Barn queries stay on the selected stable, so Supreme Q Racing and LG Racing stay separate. Stayblz keeps 1% of a barn invoice. A credit-card fee passed to the client is capped at 3%.

Prior turns go to the model as real `{ role, content }` chat messages. History comes from `global_assistant_messages` when that table has rows, otherwise from a bounded in-memory buffer keyed by user and `threadId` / `conversationId` (or `default` when the client sent none), otherwise from a sanitized `history` array on the request. The website currently sends `threadId` and keeps it only after the server returns one. Until the assistant migration is applied, `threadId` stays null, so the in-memory `default` buffer is what keeps a follow-up such as `How many in April every year` on the previous foaling-season turn. The buffer keeps 12 messages, 4,000 characters each, for 2 hours, and at most 500 conversations. Short follow-ups with prior turns go to the model instead of a Stayblz how-to or nomination matcher. No migration. pm2 stays fork mode, 1 instance.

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
