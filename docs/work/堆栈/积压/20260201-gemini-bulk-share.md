# Gemini Bulk Share - Remaining Work / Risks

Status (2026-02-01): MVP implemented (`userscripts/gemini_bulk_share.user.js` + `scripts/gemini_links_db.py`), but not battle-tested against real `gemini.google.com` DOM variants.

## Must Verify

1) /app bulk share selectors
- Risk: chat list DOM structure and the "..." menu trigger selector differs across accounts / A-B experiments.
- Acceptance: run against an account with 200+ chats; no accidental clicks; completes without getting stuck; can resume after refresh.

2) /sharing export completeness
- Risk: virtualized list; links load only when scrolling; current script auto-scrolls `document.scrollingElement` which might not be the real scroll container.
- Acceptance: exported link count matches the UI count on `/sharing` for 200+ links.

3) Share dialog close behavior
- Risk: modal close button has no aria-label; ESC may not close in some states.
- Acceptance: for 50 consecutive shares, modal always closes and the loop continues.

## Product/Policy Assumptions To Confirm

1) "Permanent" links
- `/sharing` page text says public link exists only while the associated chat remains in Gemini Apps Activity; if any part of a chat is deleted, its public link is deleted.
- Action: confirm retention/cleanup behavior for old chats on your personal accounts (e.g., after 3/6/12 months).

2) "Multiple snapshots per chat"
- Action: confirm whether one chat can have multiple concurrent public links without deleting the old one.

## Enhancements (Nice To Have)

1) Smarter auto-scroll container detection for /sharing
- Detect the actual scrollable list element instead of using `document.scrollingElement`.

2) Reduce risk of mis-clicks on /app
- Prefer an explicit selector for the row actions menu (aria-haspopup=menu) and add more guards before clicking.

3) Rate limiting / backoff
- Randomized delay + exponential backoff when dialogs fail to appear (to avoid triggering abuse detection).

4) Better dedup + history tracking in DB
- Track first_seen/last_seen per URL; keep import history per account export.
