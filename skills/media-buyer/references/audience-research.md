# Audience research

Sources, all read by the server and passed to you as facts:
- **Account audiences** (`/act_{id}/customaudiences`): website (pixel rules with retention),
  engagement and video viewers, lookalikes (origin and ratio), customer lists. Each has Meta's
  approximate size bounds and `delivery_status` (200 ready, 300 too small, 400+ not usable) and
  `operation_status` (441 still being filled; ads can run).
- **Targeting Search** (`/search?type=adinterest`) results with ids, names, paths and size. Ids are
  checked again with `adinterestvalid` before use; names can change, ids are what count.
- **Delivery estimates** (`/act_{id}/delivery_estimate`) when Meta returns one.

Strategies:
- **Broad**: location and minimum age only, Advantage+ audience on. Meta treats age/gender as
  suggestions and may reach beyond them; location and exclusions stay strict. Good default control.
- **Interest**: 1-5 related interests from Targeting Search in one flexible group (OR). Advantage
  detailed targeting can widen it for some objectives; disclose that.
- **Lookalike**: an existing ready lookalike, or one created from a ready seed of at least 100
  people (converters or buyers are best; page engagers are weaker). From v27.0 the country comes
  from the ad set's location targeting. A seed that is too small, not ready, or an unapproved
  customer list is not valid: omit and say why.
- **Retargeting**: website visitors (7/14/30-day windows only where an audience with that window
  exists or can be made from the pixel; maximum 180 days), video viewers, Page/IG engagers.
  Always exclude purchasers/converters for acquisition goals. Retargeting is its own comparison.

Never: sensitive interests, inferred protected characteristics, customer lists without approval,
or customer-level data in your output.
