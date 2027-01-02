# Claim Game card contract

Additive fields for Race Entries, the board, and Top 20 Picks. Existing fields stay. No migration. Claim Game stays free. `CLAIM_GAME_FREE` is unchanged.

`GET /api/claim-game/board` and `GET /api/claim-game/entries` are the same handler.

## Auction sales rows

Background board enrichment reads stored `auction_hips`, `auction_sales`, and `sales_history`. Live `/board` and `/entries` reads copy the snapshot and do not query those tables.

When a card has matched auction rows, it includes `salesHistoryRows`:

```json
[
  {
    "saleName": "September Yearling Sale",
    "saleDate": "2024-09-12",
    "year": 2024,
    "hip": "211",
    "status": "sold",
    "price": 190000,
    "consignor": "Taylor Made",
    "buyer": "Star Buyer"
  }
]
```

| Field | Meaning |
| --- | --- |
| `saleName` | Auction sale name. |
| `saleDate` | `YYYY-MM-DD` when stored. |
| `year` | Sale year. |
| `hip` | Hip number. |
| `status` | `sold`, `rna`, `out`, `private_sale`, or `null` when only the catalog hip is on file. |
| `price` | Whole dollars when stored. RNA with no price stays `null`. |
| `consignor` | Sale or hip consignor. |
| `buyer` | Buyer when stored. |

Rows are deduped and newest first. The field is omitted when none match. The existing `salesHistory` object (`salesPq`, `catalogSales`, `catalogSale`, `maxSalePriceUsd`) is unchanged.

A hip matches when the horse name agrees and sire or dam do not conflict. A name-only match is used only when every matching hip is the same horse.

## Stayblz Score slider fields

Race Entries cards now carry the same Stayblz Score fields Top 20 Picks already send:

`stayblzScore`, `overallScore`, `scoreTrack`, `dataConfidence`, `dataCoveragePct`, `scoreBreakdown`, `factorsAvailableCount`, `factorsTotalCount`, `valueTier`, `valueTierLabel`, `valueTierPhrase`.

`scoreBreakdown.factors` is the 7-factor list the Stayblz Score slider reads. It is on the paged `entries` cards. Duplicate tier copies keep the scalar score fields and omit the breakdown so the board page stays lean. `pickCard` stays off the card payload.

## Optional claimer filter

`GET /api/claim-game/board` and `GET /api/claim-game/entries` accept `optionalClaim=include|exclude|only`.

| Value | Result |
| --- | --- |
| `include` | Straight and optional claimers. Default. |
| `exclude` | Hide optional-claiming / AOC / OCL entries. |
| `only` | Optional-claiming / AOC / OCL entries only. |

The filter runs on the in-memory snapshot under the same board time budget. Existing `optionalClaiming=all|only|exclude`, `optionalOnly`, and `excludeOptional` still work. The response echoes `filters.optionalClaim` and `filters.optionalClaiming`. An unknown `optionalClaim` value is `400` `{ code: "optional_claim_invalid" }`.
