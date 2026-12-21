# Stall rentals

Written 2026-12-21. The website screens are a separate change. This is the API they should call.

Stall rentals stay **off** until `FEATURE_STALL_RENTALS` is exactly `on`. Missing, empty, `ON`, or `true` is off. `GET /api/features` reports `stallRentals`.

Any signed-in member can be a landlord, a renter, or both. A landlord is whoever records the rental. The monthly price is stored on that rental. `$150` is only an example.

Stayblz does not move money and does not create Stripe charges. A payment is a record that money already changed hands, including cash, a check, or a bank transfer outside Stayblz. Either the landlord or the linked renter can record a payment, and the other side can see it.

Barn billing tables (`billing_invoices`, `billing_payments`, `billing_clients`, `billing_ledger`) are not used. Those belong to a stable's Barn Office, processor invoices, and stable payouts.

Migration `migrations/202612280010_stall_rentals.sql` is **not** applied by deploy. If the flag is on and the tables are missing, the routes answer **503** `stall_rentals_unavailable`. They do not answer 500.

## Who can see a rental

The server checks the signed-in account on every read and write.

- The landlord is `landlordUserId`, set to the member who created the rental.
- The renter is `renterUserId` after the rental is linked to a Stayblz member.
- A named renter who is not linked yet is visible only to the landlord.
- Anyone else, including an admin who is not a party, gets **404** `rental_not_found`.
- A signed-out caller gets **401**.
- While the flag is off, a signed-in caller gets **404** `route_not_found`.

## Routes

All of these need sign-in.

| Method | Path | Who |
| --- | --- | --- |
| `GET` | `/api/stall-rentals` | The caller's rentals as landlord and as renter |
| `GET` | `/api/stall-rentals/lookup?email=` | Exact active Stayblz member, `{ id, displayName }` |
| `POST` | `/api/stall-rentals` | Creates a rental with the caller as landlord |
| `GET` | `/api/stall-rentals/:id` | Landlord or linked renter |
| `PATCH` | `/api/stall-rentals/:id` | Landlord only |
| `POST` | `/api/stall-rentals/:id/link` | Landlord links a named renter to a member |
| `POST` | `/api/stall-rentals/:id/payments` | Landlord or linked renter records a payment |

### Create

`POST /api/stall-rentals`

```json
{
  "renterUserId": "optional member id",
  "renterEmail": "optional Stayblz email",
  "renterName": "Canales Racing Stables",
  "stallCount": 2,
  "pricePerStall": 150,
  "priceCentsPerStall": 15000,
  "startOn": "2026-10-01",
  "endOn": null,
  "notes": ""
}
```

Send `renterUserId` or `renterEmail` to link a member, or `renterName` for a renter who can be linked later. Send either `priceCentsPerStall` (whole cents) or `pricePerStall` (dollars). There is no default price.

`stallCount` is 1 to 500. Dates are `YYYY-MM-DD`. `endOn` is optional and cannot be before `startOn`.

The answer is **201** with `{ rental, charges, payments, totals }`.

### List

`GET /api/stall-rentals` returns `{ rentals, asLandlord, asRenter }`. Each rental includes `role` (`landlord` or `renter`), stalls, the rental's monthly price, dates, and `totals`.

### Detail

`GET /api/stall-rentals/:id` returns the same `{ rental, charges, payments, totals }` as create.

Each charge is one calendar month in America/Denver:

- `periodStart`, `periodEnd`
- `stallCount`, `priceCentsPerStall` as they were when that month was first charged
- `amountCents` = stalls × that month's price per stall

A rental that started two months ago has three charges: that month, last month, and this month, unless `endOn` cuts it short. A start date in a future month creates no charge yet. Changing the stall count or price later applies to months that have not been charged yet. Months already charged keep their amounts.

### Totals

- `chargedCents`: sum of monthly charges
- `paidCents`: payments from the renter to the landlord
- `returnedCents`: payments from the landlord back to the renter
- `balanceCents`: `chargedCents - paidCents + returnedCents`. A positive balance is still owed to the landlord.

### Record a payment

`POST /api/stall-rentals/:id/payments`

```json
{
  "amountCents": 30000,
  "amount": 300,
  "paidOn": "2026-12-01",
  "method": "check",
  "direction": "renter_to_landlord",
  "reference": "",
  "note": "October stall rent"
}
```

`method` is `cash`, `check`, `bank_transfer`, or `other`. `direction` defaults to `renter_to_landlord`. Use `landlord_to_renter` when money goes back the other way. `paidOn` defaults to today in Utah. The answer is **201** with the updated ledger.

### Change or link

`PATCH /api/stall-rentals/:id` accepts `stallCount`, the price fields, `endOn` (`null` clears it), `notes`, and `renterName`. Linking uses `renterUserId` or `renterEmail` while the renter is still unlinked. `POST /api/stall-rentals/:id/link` is the same link. A renter who tries to change the rental gets **403** `landlord_only`.
