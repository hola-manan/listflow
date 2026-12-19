# Weftcode landing page

A static page with no build step. Everything it uses is in this folder: GSAP, ScrollTrigger and Lenis are in `vendor/`, the fonts are in `fonts/` and the logo is in `assets/`.

## Run it locally

```sh
cd landing
python3 -m http.server 5180
# open http://127.0.0.1:5180
```

## Deploy

Upload the folder as it is to any static host, such as GitHub Pages, Netlify, Vercel or S3.

## Files

- `index.html`: the content, as seven sections that tell the story.
- `styles.css`: the design tokens are at `:root`.
- `main.js`: the scroll animation and the hero canvas. With scripting off or reduced motion, the page shows everything without animating.
