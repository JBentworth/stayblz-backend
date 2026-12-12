# AI markings on the registration application

The four registration photos belong to the horse. Every filing for that horse uses the same front, rear, left, and right photo. `POST /api/my-horses/:id/filing-photos/check` stores them in the existing private filing file store.

`FEATURE_AI_MARKINGS` defaults on. Set it to `off` and the markings routes answer 404. See `docs/rollback.md`.

The vision call is Anthropic. It uses `ANTHROPIC_API_KEY`. The model is `claude-haiku-5-5` unless `STALLION_AI_MODEL` is set. That is the same key and model as the filing-photo check. With no key, `POST .../markings/draw` answers **503** `{ "code": "ai_unavailable", "error": "Markings drawing needs an AI key on the server. You can still type the markings and confirm them." }`. Typing a description and confirming it still works.

Only the lead owner can call these routes. Anyone else gets 404.

## Draw

`POST /api/my-horses/:id/markings/draw`

All four angles must already have passed the photo check (`check_ok` and not skipped). Otherwise **422**:

```json
{ "code": "photos_required", "error": "All four photos have to pass the check before markings can be drawn.", "missing": ["rear", "left"] }
```

The saved status is always `needs_owner_confirmation`. Unconfirmed markings are not written onto a form.

```json
{
  "status": "needs_owner_confirmation",
  "markings": {
    "face": ["star", "strip"],
    "legs": { "leftFore": "sock", "rightFore": "none", "leftHind": "none", "rightHind": "stocking" },
    "description": "Star, strip. Left fore sock. Right hind stocking."
  },
  "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 338 372\">...</svg>"
}
```

`face` is any of `star`, `strip`, `blaze`, `snip`. Each leg is `none`, `coronet`, `pastern`, `sock`, or `stocking`. The SVG is a left, right, front, and rear outline with those white marks drawn on it.

## Confirm

`PUT /api/my-horses/:id/markings/confirm`

```json
{
  "face": ["star"],
  "legs": { "leftFore": "sock", "rightFore": "none", "leftHind": "none", "rightHind": "none" },
  "description": "Star and a left fore sock. Owner checked the photos."
}
```

`description` alone is enough. A code that is not in the lists is **400**. The response is the same shape as draw, with `"status": "confirmed"`.

`GET /api/my-horses/:id/markings` returns that object, or `{ "status": null, "markings": null, "svg": null }` when nothing is saved.

## The AQHA Registration Application

`POST /api/my-horses/:id/registry-documents/aqha_registration_application/prefill` stamps the drawing into the markings diagram on page 2 and fills Head, Left Fore Leg, Right Fore Leg, Left Hind Leg, and Right Hind Leg only when the status is `confirmed`. A row still waiting on the owner leaves those boxes blank and does not draw on the diagram. The blank PDF in `assets/registry/aqha/` is unchanged. Official wording on the form is not rewritten.
