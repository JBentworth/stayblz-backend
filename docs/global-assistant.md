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

## Learning

A daily job in `src/index.ts` reads the past 24 hours of low-rated, unanswered, or corrected questions and writes `global_assistant_knowledge` rows with `status = 'draft'`. Approved rows are the only learned notes added to later prompts.

## Migration

`migrations/202612300005_global_assistant.sql` adds the five tables. Pair: `migrations/202612300005_global_assistant.down.sql`. Deploy does not apply them. Apply by hand with Actions → "Apply global assistant migration". Until then, chat and Barn Office routing still answer, reminders and proactive return empty arrays with `migrationPending: true`, and the daily job logs once and skips.
