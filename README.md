# Squallcast — weather report prototype

A minimal working version of your weather app concept: a map where 2-3 testers
can drop live weather reports (photo + condition + note), see each other's
reports as markers, like them, and leave comments.

## What's inside

- `backend/` — Node.js + Express API, talks to Postgres, serves
  uploaded photos and the frontend
- `frontend/index.html` — single-page map UI (Leaflet + OpenStreetMap tiles,
  no API key needed)
- `docker-compose.yml` — wires up Postgres and the backend together
- `backend/init.sql` — database schema, runs automatically on first startup

Accounts are simple username/password (bcrypt-hashed, JWT sessions) — no
email, no password reset. Good enough for known testers; swap in something
like Firebase/Supabase Auth before a public launch.

Photos are checked against the selected condition using Claude's vision API
before a report is allowed to post — see "AI photo verification" below for
setup.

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
```

`JWT_SECRET` signs login sessions — any long random string works, e.g.
generate one with `openssl rand -hex 32`. Changing it later logs everyone
out (existing tokens stop validating).

`ANTHROPIC_API_KEY` powers AI photo verification — get one from
[console.anthropic.com](https://console.anthropic.com). Each photo upload
costs a fraction of a cent to verify.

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

1. Open the URL, allow location + camera when prompted
2. Tap **Log in** to sign up (username + password) or log back in — the
   session is remembered on their phone after that
3. Tap **Report weather**, pick a condition, optionally attach a photo and
   note, submit — reports are posted under their logged-in username. If a
   photo is attached, it's checked against the selected condition before the
   report is allowed to post (takes a couple seconds)
4. It appears as a pin on the map for everyone within ~20 seconds (the app
   polls the server periodically — no need to refresh manually)
5. Tap any pin to like it or leave a comment
6. Tap **My gallery** to see only their own uploaded photos

## Known limits (intentional, for this stage)

- Accounts are username/password only — no email verification or password
  reset, and the map itself stays open for anyone to browse without logging
  in (only posting a report and viewing "My gallery" require an account)
- AI photo verification only checks whether the photo plausibly matches the
  selected tag — it doesn't verify location, timestamp, or that the photo is
  actually freshly taken (see "Natural next steps")
- No fake-report protection beyond requiring login — fine for known
  testers, not for public release
- Polling every 20s rather than real push updates — fine at this scale,
  would need WebSockets for a bigger rollout

## AI photo verification

Every photo upload is sent to Claude's vision API along with the selected
weather condition; the report is rejected with an explanation if the photo
doesn't plausibly match. This runs synchronously during submission (adds a
couple seconds), costs a small fraction of a cent per photo, and requires
`ANTHROPIC_API_KEY` to be set (see "Set up secrets" above) — without it,
report submission will fail whenever a photo is attached.

## Natural next steps once this proves the core loop

- Add simple photo EXIF/GPS cross-checking
- Add points for first-to-report and a basic leaderboard
- Switch polling to WebSockets for instant updates
