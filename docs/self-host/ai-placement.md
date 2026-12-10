# AI positions for comments on new revisions (optional)

When a document gets a new revision, redcolumn lines up the old and new sheets in the browser and suggests where each open comment now belongs. Comments it cannot find are listed as **Not placed**, and a person can place them by hand.

You can also connect an AI service that is asked about those comments. It is **off by default**, and a review works fully without it. Only whoever runs the server can turn it on: there is no setting in the app, and neither project admins nor users can enable it or choose where it sends anything.

redcolumn ships no AI service and is not tied to any vendor. You provide an HTTP endpoint that speaks the protocol below.

> **Turning this on sends drawing content out of your redcolumn server**, to the address you configure. Check that your contracts and your clients allow it.

## Settings

Add these to `services/server/deploy/.env` and restart the server (`docker compose up -d`):

| Variable | Required | Default | Description |
|---|---|---|---|
| `AI_PLACEMENT_PROVIDER` | Yes (to enable) | `none` | `none` (off) or `http` |
| `AI_PLACEMENT_URL` | With `http` | — | Endpoint that receives the requests. Must be `https://` (`http://` is only allowed on localhost). Redirects are not followed |
| `AI_PLACEMENT_TOKEN` | No | — | Sent as `Authorization: Bearer <token>`. Printable ASCII with no spaces or line breaks; otherwise the server does not start |
| `AI_PLACEMENT_TIMEOUT_MS` | No | `60000` | How long one answer may take (1000 to 300000) |
| `AI_PLACEMENT_RATE_LIMIT_MAX` | No | `30` | Requests per minute, limited both for each signed-in person and for each client IP address (set `TRUST_PROXY` correctly, see [Installing](install.md)) |

When it is on, the server logs the endpoint's origin at start-up.

## When anything is sent

Nothing is sent automatically. A request is made only when a signed-in person opens a new revision's open comments and chooses **Ask AI about … comments**. There is one request per comment, and only for a comment that:

- lining up the sheets looked for and did not find (never one a person marked **Not here**), and
- that person may place: they are on the side the comment belongs to, and they wrote it or are a project admin there, and
- can be changed now: neither the comment nor the review is locked, and the review is not closed.

So nothing is sent about another side's comments, or about a draft the person cannot see.

## What is sent

Each request holds, and holds only:

1. **A picture of part of the earlier page** around the comment (PNG, at most 1024 pixels a side). Either picture is drawn smaller if it would be over 4 MB.
2. **A picture of the whole new page** (PNG, at most 2048 pixels a side).
3. **The comment's text** (its comment, or failing that its text or subject), cut to 2000 characters.
4. **The comment's markup type and shape** (coordinates), the sizes of both pages, and the area the first picture shows.

The pictures are drawn from the uploaded PDF files, so they show everything printed on those pages, including title blocks, names and any annotations already in the PDF. Markups made in the review are not drawn on them.

No project or document names, file names, user names, email addresses, identifiers, replies, statuses or other comments are sent as data.

The pictures are drawn by the user's browser, because the server has no PDF renderer. The server checks that they are PNGs within the size limits but cannot check what they show.

## What happens to an answer

A position is saved as a suggestion marked **suggested by AI**. Like any suggestion, a person confirms it or chooses **Not here**, and it is left out of exports and registers until confirmed.

An answer is ignored, and the comment stays **Not placed**, if it is late, is an error, is larger than 256 KB, has a confidence below 0.5, or gives a shape that is off the page, has a different number of points, or has a `rotation` when none was sent.

## Protocol

redcolumn sends a `POST` with a JSON body. All coordinates are in PDF points from the top left of the page.

```json
{
  "version": 1,
  "markup": { "type": "cloud", "text": "Check the landing width", "geometry": { "points": [[120, 80], [220, 140]] } },
  "oldPage": {
    "width": 842,
    "height": 595,
    "region": { "x": 20, "y": 0, "width": 300, "height": 240 },
    "image": { "mediaType": "image/png", "data": "<base64>" }
  },
  "newPage": { "width": 842, "height": 595, "image": { "mediaType": "image/png", "data": "<base64>" } }
}
```

`geometry` may also have `holes` (a list of point lists) and `rotation` (degrees).

Answer with status 200 and either a position on the new page, with a confidence from 0 to 1:

```json
{ "kind": "suggested", "geometry": { "points": [[150, 96], [250, 156]] }, "confidence": 0.82 }
```

or, when there is no correct position:

```json
{ "kind": "none" }
```

`geometry` must have as many `points` as were sent, and the same `holes`, each with as many points. Include `rotation` only if one was sent.
