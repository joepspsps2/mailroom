# Recipient references

A recipient reference lets a link in an issue point to **another service you run** (a feedback form, a survey) and lets
that service find out, afterwards, which issue and which reader the answer belongs to — without putting the address in
the URL.

## Settings

| Setting | |
|---|---|
| `REF_TOKEN_SECRET` | Secret, at least 16 characters. Signs one reference per issue and recipient. |
| `REF_TOKEN_SECRET_PREVIOUS` | optional, comma-separated old secrets still accepted during a rotation (never used to sign). |
| `REF_LOOKUP_TOKEN` | Secret. The calling service sends it as `Authorization: Bearer …` to `GET /v1/ref`. Not the operator token: it can only resolve references. Without it `/v1/ref` answers 404. |

## In the template

```html
<a href="https://forms.example.com/s/feedback?ref={{recipient_ref}}&amp;answer=yes">Yes</a>
```

The value only contains `A–Z a–z 0–9 . _ -`, so it needs no encoding. If the content uses `{{recipient_ref}}` and
`REF_TOKEN_SECRET` is not set, rendering fails and the issue pauses (`render_error`) instead of sending broken links.
Test mail is signed with contact id `0`. The pre-send check does not request URLs that contain the placeholder.

## Looking a reference up

```
GET /v1/ref?token=<reference>
Authorization: Bearer <REF_LOOKUP_TOKEN>
```

```json
{ "ok": true,
  "campaign": { "id": "2027-03-01", "subject": "…", "list": "weekly" },
  "contact": { "id": 42, "email": "reader@example.com", "name": "Reader", "status": "subscribed" },
  "test": false }
```

Test mail answers `"contact": null, "test": true`. A reference with a wrong signature, an unknown issue or an unknown
contact answers 404 `{ "ok": false, "reason": "not_found" }`. Lookups are limited to 60 a minute and 2,000 a day.

## Limits to keep in mind

- A reference proves that someone holds the link from that issue, not who clicked it: forwarded mail is attributed to the
  original recipient.
- References do not expire. Rotate `REF_TOKEN_SECRET` if one leaks (see `docs/security-model.md`).
- Mail scanners open links before people do. Record an answer only on an explicit submit (POST), never on the GET that
  opens the page.
