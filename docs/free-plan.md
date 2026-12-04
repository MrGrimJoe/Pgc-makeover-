# Running on the Cloudflare free plan

Limits checked against Cloudflare's docs on 2026-10-26. Check again before launch, they change.

| What | Free allowance | What spends it here |
|---|---|---|
| Worker requests | 100,000 per day, 1,000 per minute, 10 ms CPU each | every `/api/*` call (pages, scripts, stickers and icons are static assets: free and unlimited) |
| D1 queries per Worker run | 50 | every `prepare().run/first/all`; sign-in checks take 3 of them |
| D1 rows read | 5 million per day | rows a query scans, not rows it returns: a missing index is paid for in full |
| D1 rows written | 100,000 per day | every INSERT, UPDATE and DELETE row, including upserts and deletes done by cron |
| D1 size | 500 MB per database, 5 GB per account | |
| R2 | 10 GB, 1 million writes and 10 million reads per month | uploads, and every media read that misses the browser cache |
| Worker script | 3 MB compressed (this one is about 180 KB) | |

## Rules for new code
1. A route must not loop over rows and run queries inside the loop. Use `IN (...)`, multi-row `VALUES`, or one `db.batch`.
2. Never `COUNT(*)` a table that grows per view or per request. Keep a counter column instead (see migration 016).
3. A new filter needs an index that starts with the filtered column. Check with `EXPLAIN QUERY PLAN`; "SCAN" on a big table is a bug.
4. Bound parameters: at most 100 per query. Anything that takes a list from the user needs a cap. Never bind the whole block list or a whole candidate pool: use `BLOCKED_SUBQUERY` in `worker/index.ts` (it takes the viewer's id twice) and ask for post ids in chunks of 90. `tests/ranked-feed-many-blocks.test.ts` runs the feed on a database that enforces the limit.
5. Do not compress in the Worker. Cloudflare compresses responses at the edge, and Worker CPU is only 10 ms.
6. Hashed build files are cached for a year (`public/_headers`). New unhashed static files need their own rule.
7. Outbound calls (every `fetch` to B2 or anywhere else) are limited to 50 per Worker run. Never delete files in a loop with more than one call per file: use `deleteStoredObjects` in `worker/media.ts` (one call per file by B2 file id, stops at 35 calls and hands the rest back). Whatever is left goes into `pending_storage_deletes`, and the hourly job removes it. The hourly job needs its own bucket: call `ensureMediaBucket(env)` at the start of any new entry point (`fetch` and `scheduled` both do).

## Where the budget goes (per active student per day, rough)
- Opening the app: 1 page (free) + about 5 API calls.
- Scrolling 100 posts: about 8 impression requests (one per 15 s or 20 posts) and 100 to 500 rows written.
- Posting, liking, commenting, messaging: 1 request and 1 to 4 rows each.

At about 300 rows written per student per day, 100,000 rows is roughly 300 daily-active students. Past that, the $5 Workers Paid plan (50 million rows written per month included) is the honest fix; moving "seen" and topic learning onto the phone (the feed pipeline already keeps a local history) is the free one.

## Shorts budget
- **Worker requests:** one `GET /api/shorts` per page of 8, plus one `POST .../signal` per short watched (like, skip and report add more). Someone who scrolls 40 shorts a day spends about 50 requests, so 100 students come to about 5,000 of the 100,000. If it grows, batch the signals into one request per page (not done yet).
- **D1 rows written:** each reaction writes 1 row for the person and short, updates 1 row of the short's counters, and upserts 1 to 4 interest rows (one per topic tag): 3 to 6 rows. 40 shorts is roughly 120 to 240 rows a day per student, so **Shorts about doubles the per-student write budget** in the section above. Past roughly 150 active students the $5 plan is the honest fix; batching and skipping the interest write for a short watched under 2 seconds would also help.
- **Rows read:** the list reads at most 200 candidates plus a seen-check per candidate; the hourly ingest reads the active pool (under about 1,000 rows).
- **Cron:** the ingest runs after expiry and trends in the same Worker run, and the free plan allows 50 D1 queries and subrequests per run. The ingest needs about 12 queries and 2 to 3 YouTube calls. If a midnight expiry run eats the budget the ingest fails once, logs `[cron] shorts failed`, and tries the same topic again the next hour (the topic is logged only after it succeeds).
- **YouTube quota:** about 2,400 units a day for searching (24 searches at 100), 1 per 50 videos re-checked. The free allowance is 10,000.

