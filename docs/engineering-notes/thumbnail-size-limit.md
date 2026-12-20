# Thumbnail size limit

**Problem:** `functions/api/score.js` compared the length of the base64 text with `MAX_THUMBNAIL_BYTES` (5 MB, no allowance for base64 in the constant or its comment). Base64 is about a third larger than the file, so a roughly 4 MB picture was refused although the message says "max 5 MB".

**Change:** added `decodedSize()` = floor(length * 3 / 4) minus trailing "=" signs. The request is refused only when the decoded size is larger than `MAX_THUMBNAIL_BYTES`. Refusal text and status (400) are unchanged.

**Tests:** `tests/thumbnail-size.test.mjs` (run with `npm test`, which is `node --test`). Covers exactly the limit (passes), one byte over (400), and 4 MB (passes). The endpoint is imported as a data: URL and `fetch` is faked, so no network is used.

**Status:** edits made without being able to run the tests; they must be run in review.
