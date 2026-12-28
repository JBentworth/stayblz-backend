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

## QuickBooks Desktop

Upload the standard exports as CSV, IIF, or Excel: customer list, open invoices or A/R aging, item list, payment history, and recurring transactions.

## Import

Anna maps customers to clients, sub-customers or jobs to horses, open invoices to open Barn Office invoices, and items to charge names. The review card is shown before import. Imported invoices keep their numbers, dates, and balances. They are not sent unless the owner later approves a send.

A second import of the same external ids does not create a second copy. Undo removes the rows that batch created.

## Migration

`migrations/202612290024_quickbooks_import.sql` with down file `migrations/202612290024_quickbooks_import.down.sql`. Deploy does not apply it. Apply it by hand with Actions → "Apply Anna migrations".

## Routes

Under `/api/workspace/billing/quickbooks`, signed-in owner or manager:

- `POST /connect`
- `GET /callback` uses the signed-in session and the one-time OAuth state. It does not need `X-Stayblz-Stable`.
- `POST /disconnect`
- `POST /preview` `{ source: "qbo" | "desktop", filename?, body? }`
- `POST /import` `{ batchId, confirm: true }`
- `POST /undo` `{ batchId, confirm: true }`
