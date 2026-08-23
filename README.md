# Squallcast — community weather reporting

A weather app built around live reports from actual people: testers drop a
photo + condition + note on a map, see each other's reports, like and
comment on them, and earn points for reporting first, attaching a photo,
and completing daily quests. Two layers of automated checks (AI photo
content matching + EXIF authenticity) push back on reports that don't look
genuine.

## What's inside

- `backend/` — Node.js + Express API, talks to Postgres, serves uploaded
  photos and the frontend
- `frontend/` — vanilla JS, multi-page (no framework, no build step):
  - `index.html` (`/`) — the live map (Leaflet + OpenStreetMap tiles, no
    API key needed); click anywhere for the current real-world conditions
  - `report.html` (`/report`) — submit a weather report
  - `login.html` (`/login`) — sign up / log in
  - `profile.html` (`/profile`) — change avatar/username, view achievements
  - `gallery.html` (`/gallery`) — your two photo albums
  - `explore.html` (`/explore`) — public feed of everyone else's photos
  - `photo.html` (`/photo`) — single-report detail view
  - `quests.html` (`/quests`) — today's quests
  - `leaderboard.html` (`/leaderboard`) — top reporters
  - `common.js` — shared helpers (auth, header nav, tag metadata, badges)
    loaded on every page
- `docker-compose.yml` — wires up Postgres and the backend together
- `backend/init.sql` — database schema, runs automatically on first startup
  (the backend also runs an idempotent migration on every boot, so existing
  deployments pick up new columns/tables without losing data)

URLs are extension-free (`/report`, not `/report.html`).

Accounts are simple username/password (bcrypt-hashed, JWT sessions) — no
email, no password reset. Good enough for known testers; swap in something
like Firebase/Supabase Auth before a public launch.

## Features

**Reporting & the map**
- Pick a condition (clear, cloudy, rain, storm, snow, fog), optionally
  attach a photo and note, and it drops as a pin for everyone
- Reports age off the map after 24 hours (they stay visible in Explore and
  in the reporter's gallery)
- Click any empty spot on the map to see the real current conditions there
  (temperature, wind, precipitation) via the free Open-Meteo API — no key
  required
- Reports poll every 20s so testers see each other's pins without refreshing

**Photo checks** — see the two dedicated sections below for detail
- AI content verification (Claude checks the photo plausibly matches the
  selected condition)
- EXIF authenticity check (timestamp + GPS plausibility)
- A ✅ Verified / ⚠️ Unverified badge shows on every photo based on the
  authenticity check

**Accounts & profile**
- Sign up / log in, avatar upload, and rename (`/profile`) — renaming
  re-issues your session token but doesn't rewrite the name on posts you've
  already made (see "Known limits")
- Header shows your avatar with a dropdown (View profile / Log out) instead
  of a bare logout button

**Social**
- Like any report once per account (heart fills in, re-clicking doesn't
  double-count)
- Comment on any report, no login required
- `/explore` — a Pinterest-style feed of every other user's photos,
  shuffled so the same poster doesn't cluster in a run (degrades gracefully
  if there are only 1-2 posters); excludes your own posts when logged in
- `/gallery` — two clickable album tiles, "Posts I've made" and "Posts I've
  liked" (liking your own post puts it in both)
- Flag any report once per account (🚩 Report, next to Like) if it looks
  faked — see "Community flagging" below

**Gamification**
- Points: +10 base, +5 for a photo, +20 for being first to report a given
  spot, plus quest bonuses
- `/quests` — 3 quests are picked each day from a pool of 7 (Early Bird,
  Night Owl, Rain Watch, Storm Alert, Snow Day, Say Cheese, Storyteller);
  everyone sees the same 3 on a given day, and each is awarded once per
  account per day, automatically, the moment a matching report is posted
- `/profile` — 5 achievements computed live from your stats: First Report,
  First to the Scene, Storm Chaser, Photographer (5+ photos), Century Club
  (100+ points)
- `/leaderboard` — public ranking by total points

## Deploying on Ubuntu Server

### 1. Install Docker

```bash
sudo apt update
sudo apt install -y docker.io docker-compose-v2
sudo systemctl enable --now docker
sudo usermod -aG docker $USER   # log out/in after this so you can run docker without sudo
```

### 2. Copy this project onto the server

From your own machine:

```bash
scp -r weather-prototype your-user@your-server-ip:~/
```

Or, if you push this to a private git repo, just `git clone` it on the server instead.

### 3. Set up secrets

Create a file named `.env` next to `docker-compose.yml` (this file is
gitignored — its contents are never committed) containing:

```
JWT_SECRET=your-long-random-string-here
ANTHROPIC_API_KEY=sk-ant-your-key-here
ADMIN_SECRET=your-long-random-string-here
```

`JWT_SECRET` signs login sessions — any long random string works, e.g.
generate one with `openssl rand -hex 32`. Changing it later logs everyone
out (existing tokens stop validating).

`ANTHROPIC_API_KEY` powers AI photo verification — get one from
[console.anthropic.com](https://console.anthropic.com). Each photo upload
costs a fraction of a cent to verify. Without a valid key, report
submission fails whenever a photo is attached (everything else keeps
working).

`ADMIN_SECRET` (optional) — another random string (`openssl rand -hex 24`
works fine), gates the flagged-reports review endpoint. Leave it unset and
that endpoint just always refuses — nothing else depends on it. See
"Community flagging" below.

### 4. Start it

```bash
cd weather-prototype
docker compose up -d --build
```

First run takes a minute or two (pulling images, installing dependencies).
After that:

```bash
docker compose ps        # check both containers are "healthy"/"running"
docker compose logs -f backend   # watch logs if something looks off
```

### 5. Open it

- On the server itself: `http://localhost`
- From your testers' phones: `http://YOUR_SERVER_IP` (if on a VPS with a
  public IP) — no port needed, it's mapped to 80

**Important for phone camera/GPS access:** browsers only allow camera and
precise geolocation over HTTPS (or `localhost`). A bare `http://IP_ADDRESS`
will likely block the photo capture and auto-location features on phones.
For a quick prototype with 2-3 known testers, the easiest fix is a free
**Cloudflare Tunnel**, which gives you an HTTPS URL without any certificate
setup:

```bash
# one-time setup
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o cloudflared
chmod +x cloudflared
sudo mv cloudflared /usr/local/bin/

# run a quick tunnel (gives you a random trycloudflare.com HTTPS URL)
cloudflared tunnel --url http://localhost:80
```

Share the `https://xxxx.trycloudflare.com` URL it prints with your testers.
This also works if you're self-hosting at home instead of on a VPS — no
router port forwarding needed.

### 6. Stopping / resetting

```bash
docker compose down          # stop everything, keep data
docker compose down -v       # stop everything AND wipe the database
```

Uploaded photos live in `./uploads` on the host, so they survive `docker
compose down` unless you delete that folder yourself.

## How testers use it

1. Open the URL — the map and `/explore` are browsable without an account
2. Tap **Log in** to sign up (username + password) or log back in — the
   session is remembered on their phone after that
3. Tap **Report weather**, pick a condition, optionally attach a photo and
   note, submit. If a photo is attached, it's checked for authenticity
   (EXIF) and then against the selected condition (AI) before the report
   is allowed to post — takes a couple seconds
4. It appears as a pin on the map for everyone within ~20 seconds, tagged
   with points earned (and any quest completed) in a toast on return to the
   map. The pin ages off the map after 24 hours
5. Tap any pin (or a card in Explore/gallery) to like it or leave a comment
6. Check **Quests** for today's 3 challenges, **Leaderboard** for the
   overall ranking, **Explore** for everyone else's photos, and **My
   gallery** for their own posts and liked posts, split into two albums
7. Tap their avatar (top right, once logged in) → **View profile** to
   change their avatar/username or see which achievements they've unlocked

## Known limits (intentional, for this stage)

- Accounts are username/password only — no email verification or password
  reset, and the map/Explore stay open for anyone to browse without
  logging in (posting, liking, commenting-as-yourself*, and gallery/profile
  require an account)
- Renaming your username re-signs your session but does **not** rewrite
  the name stored on reports you already posted, so the leaderboard and
  old report cards keep showing your previous name for historical posts —
  fine for casual testing, would need a live join on a stable user ID
  before a real launch
- Authenticity checking relies on EXIF metadata the photo happens to carry
  — many phones/browsers strip GPS (and sometimes all EXIF) on upload,
  which shows as "unverified" rather than a hard failure. There's still no
  way on a plain website to prove a photo came from a live camera rather
  than the gallery — that needs a native app (device attestation)
- No fake-report protection beyond requiring login — fine for known
  testers, not for public release
- Polling every 20s rather than real push updates — fine at this scale,
  would need WebSockets for a bigger rollout

\* comments don't actually require login today — anyone can type a display
name and comment; only likes are tied to an account.

## AI photo verification

Every photo upload is sent to Claude's vision API along with the selected
weather condition; the report is rejected with an explanation if the photo
doesn't plausibly match. This runs synchronously during submission (adds a
couple seconds), costs a small fraction of a cent per photo, and requires
`ANTHROPIC_API_KEY` to be set (see "Set up secrets" above) — without it,
report submission will fail whenever a photo is attached.

## Photo authenticity verification

Alongside the AI content check, each photo's EXIF metadata is checked
against the report: the timestamp must be within the last hour, and if the
photo carries GPS coordinates they must be within 5km of the claimed
location. A report is rejected only when EXIF data is present and clearly
contradicts the claim — missing EXIF (common, especially after apps or
messaging services strip it) just shows as "⚠️ Unverified" rather than
blocking the post. Passing either check (or both) shows "✅ Verified".

## Community flagging

Automated checks (AI content match + EXIF authenticity) can't catch
everything — a photo of a photo, or a request crafted to bypass the app
entirely, would pass both. Any logged-in user can flag a report once
(🚩 Report, with an optional reason) as a human backstop for exactly that
gap. Flag counts aren't shown publicly, to avoid turning it into a
pile-on/harassment vector — they're only visible via:

```
GET /api/admin/flagged-reports?secret=YOUR_ADMIN_SECRET
```

which lists flagged reports sorted by flag count, with each flag's reason.
Flagging doesn't take any automatic action (nothing is hidden or deleted)
— it's purely a queue for a human to review and act on manually for now.

## Natural next steps once this proves the core loop

- Switch polling to WebSockets for instant updates
- Store a stable `user_id` on the leaderboard/report display instead of a
  denormalized name snapshot, so renames don't split someone's history
- Device attestation via a native app, if camera-only capture becomes a
  hard requirement
