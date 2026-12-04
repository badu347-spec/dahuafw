# Dahua Download Portal

A one-page helper for customers: **type a Dahua model → get the Datasheet, User Manual and Firmware in one tap.**

It replaces the old 6-step path on `dahuasecurity.com`
(home → search → filter Products → View More → Download tab → switch to Technical Specifications/Firmware).

---

## Why it needs a server

`dahuasecurity.com` sends **no CORS headers**, so a browser page can never read its search results or
product pages directly. This app does the reading server-side and returns clean JSON to the phone.

| Endpoint | What it does |
|---|---|
| `GET /api/search?q=NVR5216` | Dahua's fuzzy product search → model, title, image, URL |
| `GET /api/product?path=/products/...` | Parses the product page's Download block into groups |

How the data is read (same content a visitor would click through):

- **Search** — `https://www.dahuasecurity.com/search?type=products&keyword=…` (server-rendered HTML, includes discontinued models).
- **Product** — the product page already contains the entire Download block, grouped as
  `Technical Specifications` (`data-pane="0-0"`) and `Firmware & Integration` (`data-pane="0-1"`).
  Each file is an `<a class="download-item">` pointing straight at
  `materialfile.dahuasecurity.com`, which serves files openly with `Content-Length` — so mobile
  browsers download them normally.

Results are cached for 15 minutes and each IP is limited to 40 requests/minute.

---

## Run locally

```bash
npm install
npm start
# http://localhost:3000
```

## Deploy (free tier)

### Render (recommended — free Node hosting)

1. Push this folder to a GitHub repo.
2. On [render.com](https://render.com) → **New → Web Service** → pick the repo.
3. It reads `render.yaml` automatically (build: `npm install`, start: `node server.js`).
4. You get a URL like `https://dahua-downloads.onrender.com`.

> Free instances sleep after ~15 min idle; the first visit then takes ~30 s to wake.
> For WhatsApp groups at scale, upgrade to the $7 Starter plan so it never sleeps.

### Railway / Fly.io / any VPS

`Dockerfile` is included. `PORT` is respected (`process.env.PORT`).

---

## URLs you share

| Link | Use it for |
|---|---|
| `https://yourdomain.com` | The main page — put this in bio / status |
| `https://yourdomain.com/m/NVR5216-EI` | Deep link straight to one model's downloads |
| `https://yourdomain.com/?q=IPC-HDW` | Pre-filled search (fuzzy, shows all matches) |

**Recommended domain:** something short and speakable, e.g. `fw.dahuapak.com` or `dahuafw.pk`.

### Suggested WhatsApp message

> Dahua firmware, manuals & datasheets — search your model and download directly 👇
> https://fw.dahuapak.com
>
> e.g. type NVR5216-EI → firmware + manual + datasheet in one screen.

---

## Known limits (read this before promoting it)

1. **The search is Dahua's own.** It is fuzzy and matches model prefixes, but it only knows models
   that exist in Dahua's product database. Some older models return nothing, e.g.
   `IPC-HDW2431TM-AS-S2` — Dahua's site itself has no page for it. The app then shows
   *"No match found"* with a hint to include the full suffix (`-AS-S2`).
   *Tip for customers:* search a shorter prefix (`IPC-HDW2431` or `IPC-HDW`) to see all variants.
2. **Suffix matters.** `NVR5216-EI` and `NVR5216-EI2` are different products with different firmware.
3. **This is not an official Dahua property.** Files are served from Dahua's own servers, and the
   page links back to the official product page — but the footer states it is an independent helper.
4. **If Dahua changes their HTML**, the parsers in `server.js` (`parseSearchResults`, `parseDownloads`)
   need updating. Both are isolated in one file for easy repair.

## Files

```
server.js          scraping + API + static hosting
public/index.html  the entire UI (no build step, no framework)
render.yaml        Render blueprint
Dockerfile         any-container deploy
```
