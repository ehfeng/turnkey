# Turnkey typography

The files in `preview/brand` are the unmodified Latin WOFF2 subsets from Google Fonts. Both Barlow families share [the Barlow license](barlow-OFL.txt). IBM Plex Mono uses [the IBM license](ibmplexmono-OFL.txt).

| Family | Weight | Source |
| --- | --- | --- |
| Barlow | 400, 500, 600, 700 | [Google Fonts v13](https://fonts.google.com/specimen/Barlow) |
| Barlow Semi Condensed | 700 | [Google Fonts v16](https://fonts.google.com/specimen/Barlow+Semi+Condensed) |
| IBM Plex Mono | 400 | [Google Fonts v23](https://fonts.google.com/specimen/IBM+Plex+Mono) |

Use `--display` for headings, `--sans` for text and controls, and `--mono` for measurements and drawing annotations. The logo keeps its original lettering. System fallbacks cover other scripts and unavailable fonts.

The hosted site serves individual faces from its own origin. Keep the relative URLs with `?inline` in `preview/brand.css` so that Vite and the source preview builder embed the same faces in portable stylesheets. These viewers can be saved and served under a different path without a font endpoint.

## Saved previews

The isolated host verifies signed requests and known historical source stylesheets before adding the current typefaces to the CSS response. The app also supplies these faces for the fixed renderer of a published preview. Archive downloads, manifests and revision IDs keep their original bytes. Custom stylesheets and unsupported renderer formats pass through unchanged.

Build the isolated preview Worker with the matching Turnkey package. The hosted-source template runs `node build-preview.mjs` before bundling to embed the faces without a separate font endpoint. For a custom gateway, pass the generated `previewTypography` string to `serveCloudflareSourcePreview` and permit `font-src data:` on the sandboxed document. Install the same compiler archive on the project and compute hosts for new outputs. Check both a saved room draft and a new build after rollout.
