# tjzcqd: clear 400s from the scoring endpoint

## Change
- `functions/api/score.js`: body that is not valid JSON, or not a plain object, returns 400 `Invalid request body` (after the rate limit and key checks, as before).
- A thumbnail with a given (not undefined/null) `thumbnail_media_type` outside `ALLOWED_MEDIA_TYPES` returns 400 `Unsupported thumbnail type`. Missing type still defaults to `image/png`.
- `package.json`: added `"test": "node --test"`.
- `tests/score.test.mjs`: imports the endpoint as a data: URL (no build change), fakes `fetch`, uses a distinct client IP per test.

## Notes
- Tests were not run in the authoring environment (no shell); run `npm test` before merging.
- An empty-string media type counts as "given" and is rejected.
