# Presentation deck

- [`rugproof-deck.pdf`](rugproof-deck.pdf): the 15-slide deck (16:9) for the live presentation.
- [`deck.html`](deck.html) and [`deck.css`](deck.css): its source. Self-contained: system fonts, inline SVG diagrams, no external resources.
- [`img/`](img/): screenshots of the hosted app on preprod (Verify and Buy views for the demo token), captured with headless Chrome on 10 Dec 2026 at 21:00 UTC.
- [`speaker-script.md`](speaker-script.md): the 20-minute talk track with timings and the live-demo runbook.
- [`judges-qa.md`](judges-qa.md): likely questions with short answers.
- [`video-script.md`](video-script.md): the 2-minute demo video shot list.

## Rebuild the PDF

From this directory, with Google Chrome installed (macOS path shown):

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --disable-gpu --no-pdf-header-footer --print-to-pdf="$PWD/rugproof-deck.pdf" "file://$PWD/deck.html"
```

The page size (1280 x 720 CSS px, 16:9) comes from `@page` in `deck.css`. Open `deck.html` in a browser to preview the slides.
