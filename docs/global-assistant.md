# Global Self-Learning Stayblz AI

One signed-in assistant across Stayblz. Anna still powers Barn Office inside it. Existing `/api/workspace/billing/assistant/*` and Owner Anna routes stay as they are.

These beta routes are free for every signed-in member. They do not check a payment method and they do not answer `billing_unavailable`.

## Routes

All under `/api/ai/assistant`, behind sign-in:

- `POST /chat` `{ message, route, threadId?, pageContext? }`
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

## Learning

A daily job in `src/index.ts` reads the past 24 hours of low-rated, unanswered, or corrected questions and writes `global_assistant_knowledge` rows with `status = 'draft'`. Approved rows are the only learned notes added to later prompts.

## Migration

`migrations/202612300005_global_assistant.sql` adds the five tables. Pair: `migrations/202612300005_global_assistant.down.sql`. Deploy does not apply them. Apply by hand with Actions → "Apply global assistant migration". Until then, chat and Barn Office routing still answer, reminders and proactive return empty arrays with `migrationPending: true`, and the daily job logs once and skips.
