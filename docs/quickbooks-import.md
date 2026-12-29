# QuickBooks import

Off unless `FEATURE_QUICKBOOKS_IMPORT` is exactly `on`. `GET /api/features` then reports `quickbooksImport: true`.

Stayblz never asks for a QuickBooks username or password.

## QuickBooks Online

Use the official QuickBooks Online Accounting API and Intuit OAuth 2.0.

Jason must create an Intuit developer app:

1. Create the app at https://developer.intuit.com
2. Set the redirect URI to `https://stayblz-app.com/api/workspace/billing/quickbooks/callback` (or `QUICKBOOKS_REDIRECT_URI`)
3. Put the client id and secret in the API env as `QUICKBOOKS_CLIENT_ID` and `QUICKBOOKS_CLIENT_SECRET`
4. Set `QUICKBOOKS_TOKEN_ENC_KEY` to 32 bytes of base64
5. Production keys need Intuit's production app review before a live barn can connect

The connect scope is read-only accounting: `com.intuit.quickbooks.accounting`. Tokens are encrypted with AES-256-GCM. Refresh runs when the access token is near expiry. Disconnect revokes the refresh token and deletes the local row.

`GET /status` returns `{ onlineConfigured }`. That value is true only when the client id, client secret, and token encryption key are all set, so the Barn Office screen can hide Connect instead of showing a 503.

## QuickBooks Desktop and barn spreadsheets

Upload the standard exports as CSV, IIF, or Excel: customer list, open invoices or A/R aging, item list, payment history, and recurring transactions.

Barns can also paste a Google Sheets range or upload a Stayblz CSV. `GET /template.csv` downloads `Invoice #,Owner,Horse,Invoice Date,Due Date,Service Period Start,Service Period End,Amount,Open Balance,Status,Memo` with one example row.

Preview reads tab-separated pastes and comma-separated files, keeps quoted cells that contain line breaks, skips QuickBooks title rows above the real header, and accepts Excel serial dates such as `46356`. Open Balance, Balance, or Amount Due is used ahead of the original Amount. A `Paid` status records paid history with a zero open balance. Duplicate invoice numbers in one upload are listed and left out of the open-balance total. Unreadable rows stay in `skipped` with the row number and a plain-English reason.

`POST /preview` accepts an optional `mapping` of column index or header name to a canonical field, plus pasted `text`. Detected headers and the applied mapping are stored on the batch `summary`. That preview route accepts JSON up to 5 MB. Other routes keep the 32 KB JSON cap.

## Import

Anna maps customers to clients, sub-customers or jobs to horses, open invoices to open Barn Office invoices, and items to charge names. The review card is shown before import. Imported invoices keep their numbers, dates, and balances. Invoice-only uploads match existing `billing_clients` and barn horses in the same `stable_id` by normalized name. They are not sent on import. An owner or manager can later email an open imported invoice with `POST /invoices/:id/email` and `{ "confirm": true }`; the number and status stay the same. Paid rows are stored as paid history. Insert clashes, including an existing invoice number, are returned in `conflicts` or `skipped` and kept on the batch summary.

A second import of the same external ids does not create a second copy. Undo removes the rows that batch created.

## Migration

`migrations/202612290024_quickbooks_import.sql` with down file `migrations/202612290024_quickbooks_import.down.sql`. Deploy does not apply it. Apply it by hand with Actions → "Apply Anna migrations". Sheets-friendly preview and import reuse `quickbooks_import_batches.summary` and `quickbooks_import_rows`. No new migration.

## Routes

Under `/api/workspace/billing/quickbooks`, signed-in owner or manager:

- `GET /status` `{ onlineConfigured }`
- `GET /template.csv`
- `POST /connect`
- `GET /callback` uses the signed-in session and the one-time OAuth state. It does not need `X-Stayblz-Stable`.
- `POST /disconnect`
- `POST /preview` `{ source: "qbo" | "desktop", filename?, body?, bodyBase64?, text?, mapping? }`
- `POST /import` `{ batchId, confirm: true }`
- `POST /undo` `{ batchId, confirm: true }`
