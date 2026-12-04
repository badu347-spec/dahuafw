# Deploy to Fly.io — working instructions

## What was actually wrong

Your Fly app **is running**, but it is running an **old `server.js`**.

Proof (before the fix):

| Request | Result |
|---|---|
| `GET /api/health` | `200` |
| `GET /` | `404`, body = `<pre>Not Found</pre>`, **136 bytes** |

That 136-byte reply is Express's *built-in* last-resort error. It can only happen
when **no route matched at all**. The current `server.js` always ends with a
catch-all that sends `index.html` (24,422 bytes). So the container was **not**
running the code in your folder.

Two consequences:

1. The repo is **private** (`github.com/badu347-spec/dahuatechnicalengineer`
   returns 404 to anonymous requests), so I cannot read or push it. Whatever was
   uploaded is not the current tree.
2. Fly had no `fly.toml`, so it guessed the start command. If the guess is wrong
   the app still boots but serves nothing useful.

## The fix, in order

### Step 1 — Replace these files in your GitHub repo

Upload/replace these **five** files at the repo root. Keep the folder structure
exactly:

```
server.js          <- replace
package.json       <- replace
package-lock.json  <- replace (optional but recommended)
Dockerfile         <- replace
fly.toml           <- NEW file
.dockerignore      <- NEW file
public/index.html  <- MUST exist, 24,422 bytes
```

The single most likely cause of your 404: **`public/index.html` never made it
into the repo.** GitHub's drag-and-drop uploader silently skips folders unless
you drag the folder itself. Verify on GitHub that you can open
`public/index.html` in the web UI and see the HTML.

### Step 2 — Install flyctl (already installed on this PC)

```
flyctl version
```

### Step 3 — Log in

```
flyctl auth login
```

### Step 4 — Deploy from your project folder

Open a terminal **in** the folder that holds `fly.toml` (the one you uploaded):

```
cd path\to\dahuatechnicalengineer
flyctl deploy --remote-only
```

`--remote-only` is important: **Docker is not installed on your PC**, so the
build must happen on Fly's builders.

The build now **fails loudly** if `public/index.html` is missing:

```
 BUILD FAILED: public/index.html is missing or empty.
```

If you see that, Step 1 is not done. If the build succeeds you will see:

```
UI size: 24422 bytes
```

### Step 5 — Verify

```
curl https://dahuatechnicalengineer.fly.dev/api/health
```

Expected:

```json
{"ok":true,"build":"v3-2026-12-04","uiBytes":24422,...}
```

* `build` proves the new code is live.
* `uiBytes: 24422` proves the page file is inside the image.
* `uiBytes: -1` means the page is still missing.

Then open `https://dahuatechnicalengineer.fly.dev` in a browser. You should see
the red Dahua Download Center hero and the search box.

### Step 6 — No-GitHub fallback

If GitHub upload keeps failing, deploy straight from this folder without a repo:

```
cd path\to\dahua-firmware-portal
flyctl deploy --remote-only
```

Fly uploads the local directory. No `git push` involved. This is the fastest
path if the repo is the problem.

## About `DahuaPk.com/fw`

That domain **does not exist** (`DahuaPk.com` returns NXDOMAIN — unregistered).
`dahua.pk` is registered but belongs to someone else. So the address cannot work
as typed until you buy a domain.

Three honest options:

| Option | Address you share | Cost |
|---|---|---|
| Use the Fly subdomain | `dahuatechnicalengineer.fly.dev` | free |
| Shorter Fly app name | `dahuafw.fly.dev` (rename app) | free |
| Buy a domain | `dahuapk.com` -> `dahuapk.com/fw` | ~PKR 3,000/yr |

If you want `dahuapk.com/fw` specifically, note `/fw` needs a redirect rule on
top of the domain. Tell me and I will add the rewrite so `/fw` serves the portal.

## Free-tier reality check

* Fly free allowance: a small shared-CPU machine that sleeps when idle. First
  visit after a quiet period takes ~3–5 seconds to wake. That is normal.
* Render: still asks for a card even on the $0 plan ($1 temporary auth). That is
  Render's policy, not something we can code around.
