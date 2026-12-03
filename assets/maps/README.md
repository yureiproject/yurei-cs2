# Local map media

Place bundled map media under `assets/maps/<Map>/<lineups|boosts|callouts>/`.
The file name (without extension) becomes the title shown in the app.

- lineups, boosts: `.mp4`, `.webm`, `.mov`, `.m4v`
- callouts: `.png`, `.jpg`, `.jpeg`, `.webp`

`local-map-media.js` is generated automatically by `scripts/generate-local-map-media.cjs`
(run by `npm start`, `npm run dist:win` and the release workflow). Do not edit it by hand.

Videos are delivered to all users as part of the next Yurei update. Keep files reasonably compressed because they increase the installer and update download size.
