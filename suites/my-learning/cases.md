# My Learning — overview and progress

Compiled from existing unit tests. These Learning Guide ids are not Overlay kernel law.
The suite combines store tests with route checks.
Signed-out HTTP I/O lives in `tests/io/my-learning.test.ts`. Store unit tests do not prove signed-out HTTP.

## ML-FR-004 Course cards


### Functional
- Title: An entitled course appears after the learner starts it
- Steps: Sign in; open My Learning overview
- Expected: A started, entitled course has a card. Purchase or preview alone creates none.


### Negative
- Title: Signed-out user is rejected
- Steps: GET /api/my-learning/overview, GET /api/entitlements/check, and POST /api/study/events with no session (`tests/io/my-learning.test.ts`)
- Expected: HTTP 401 `{ ok: false, error: "Sign in is required." }` on each; no other user's data. After register/quote/checkout/demo confirm, GET overview is 200. Expired `validTo` (unit helper `readProductData`/`writeProductData`) makes check `allowed: false` and locked study/events 403. INV-expired-no-learn GET overview stays 200.


### Edge
- Title: Purchased with no opened Learning Point does not invent a card
- Steps: Complete purchase; do not open a Learning Point
- Expected: Entitlement exists; course list stays empty (LEARN-02 lock, same leaf)
- Title: Card and unique-LP progress stay aligned
- Steps: Open one Learning Point (ML-FR-007); return to overview
- Expected: The card records one opened Learning Point. The legacy Course progress field remains zero.
## ML-FR-007 Learning Point opens and resume positions


### Functional
- Title: A mode switch restores the last reviewed point in that mode
- Steps: Review an earlier text and video point after a later one in `tests/io/course-mode-position.test.ts`. Switch modes.
- Expected: Text and video resume at their respective reviewed points. Switching preserves study events and entitlements.
- Title: Opening a Learning Point counts once
- Steps: Open one LP on a two-LP course
- Expected: One opened point out of two. The compatibility progress value stays zero.


### Negative
- Title: Resume requires a valid session and access to the requested lesson
- Steps: Request a mode change without a session. Request a private lesson as another learner without access and after entitlement expiry.
- Expected: No session returns 401. Both denied private lesson requests return 404.
- Title: Repeating the same Learning Point does not increase progress
- Steps: Open the same LP three times
- Expected: The opened count remains one and the progress value stays zero.


### Edge
- Title: Missing legacy positions recover from the last review
- Steps: Remove the stored text position after reviewing an earlier point. Switch to text.
- Expected: The latest text event restores the reviewed point.
- Title: Duration / +300s inject is not the source of truth
- Steps: Complete-by-duration or burst video_progress on one LP
- Expected: Unique-LP progress unchanged
- Title: Unique-LP progress does not become time progress after refund
- Steps: Purchase; open one LP; refund; read overview
- Expected: Elapsed time cannot restore a Course percentage. Refund behaviour requires separate evidence.
