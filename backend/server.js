const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const Anthropic = require('@anthropic-ai/sdk');
const exifr = require('exifr');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.warn('JWT_SECRET is not set — using an insecure default. Set it in docker-compose.yml before real use.');
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// Guarded so a missing/invalid ANTHROPIC_API_KEY only breaks photo
// verification (handled per-request below), not the entire server at boot.
let anthropic = null;
try {
  anthropic = new Anthropic(); // reads ANTHROPIC_API_KEY from env
} catch (err) {
  console.warn('Anthropic client not initialized (ANTHROPIC_API_KEY missing?) — photo verification will be unavailable:', err.message);
}

// Mirrors the TAGS list in frontend/common.js — used to phrase the
// vision-verification prompt and the rejection message in plain English.
const WEATHER_TAG_DESCRIPTIONS = {
  sun: 'clear or sunny skies',
  cloud: 'cloudy conditions',
  rain: 'rain',
  storm: 'a storm — heavy rain, lightning, or high winds',
  snow: 'snow or snowy conditions',
  fog: 'fog or low-visibility haze',
};
const SUPPORTED_VERIFY_MIME_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

// Asks Claude to look at the uploaded photo and judge whether it plausibly
// shows the reported weather condition. Returns { matches, reason }.
async function verifyPhotoMatchesWeather(filePath, mimeType, weatherTag) {
  if (!anthropic) throw new Error('Photo verification is not configured (missing ANTHROPIC_API_KEY)');

  const description = WEATHER_TAG_DESCRIPTIONS[weatherTag];
  if (!description) return { matches: true, reason: 'Unrecognized tag — skipped verification' };

  const imageData = fs.readFileSync(filePath).toString('base64');
  const response = await anthropic.messages.create({
    model: 'claude-opus-5',
    max_tokens: 256,
    output_config: {
      effort: 'low',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: {
            matches: { type: 'boolean' },
            reason: { type: 'string' },
          },
          required: ['matches', 'reason'],
          additionalProperties: false,
        },
      },
    },
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mimeType, data: imageData } },
        {
          type: 'text',
          text: `Does this photo plausibly show ${description}? Judge only what is visible in the image itself. Keep "reason" to one short sentence.`,
        },
      ],
    }],
  });

  if (response.stop_reason === 'refusal') {
    throw new Error('Photo verification was declined');
  }
  const textBlock = response.content.find((b) => b.type === 'text');
  if (!textBlock) throw new Error('Photo verification returned no result');
  return JSON.parse(textBlock.text);
}

// --- Photo authenticity (EXIF) ---
// Checks that the photo is genuinely fresh and from roughly the claimed
// location — the parts of the original "GPS + camera + timestamp
// verification" idea that a plain website can actually enforce (no device
// attestation without a native app). Camera photos often embed when and
// where they were taken; downloaded/old/edited images usually don't, or
// disagree with the claim.
const MAX_PHOTO_AGE_MIN = 60; // photo must have been taken within the last hour
const MAX_CLOCK_SKEW_MIN = 5; // tolerate a little drift before calling a future timestamp suspicious
const MAX_GPS_DISTANCE_KM = 5; // matches the "~5km" scale already used for first-to-report clustering

function haversineDistanceKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Returns { status: 'verified' | 'unverified' } or { status: 'rejected', reason }.
// 'verified' means at least one of (timestamp, GPS) was present in the EXIF
// data and checked out; 'unverified' means neither was present to check —
// common (many phones/browsers strip this), and not treated as suspicious
// on its own. Only an EXIF value that's actually present and clearly wrong
// causes a rejection.
async function verifyPhotoAuthenticity(filePath, claimedLat, claimedLng) {
  let exif = null;
  try {
    exif = await exifr.parse(filePath, { gps: true });
  } catch (err) {
    exif = null; // unreadable/no EXIF segment — treated as unverified below, not an error
  }

  let timestampPassed = false;
  const photoTime = exif && (exif.DateTimeOriginal || exif.CreateDate);
  if (photoTime instanceof Date && !isNaN(photoTime.getTime())) {
    const ageMin = (Date.now() - photoTime.getTime()) / 60000;
    if (ageMin > MAX_PHOTO_AGE_MIN) {
      const ageDescription = ageMin > 120 ? `${Math.round(ageMin / 60)} hours` : `${Math.round(ageMin)} minutes`;
      return { status: 'rejected', reason: `This photo appears to be about ${ageDescription} old — reports need a photo taken within the last hour.` };
    }
    if (ageMin < -MAX_CLOCK_SKEW_MIN) {
      return { status: 'rejected', reason: "This photo's timestamp is in the future, which usually means its metadata was altered." };
    }
    timestampPassed = true;
  }

  let gpsPassed = false;
  const photoLat = exif && exif.latitude;
  const photoLng = exif && exif.longitude;
  if (typeof photoLat === 'number' && typeof photoLng === 'number') {
    const distanceKm = haversineDistanceKm(photoLat, photoLng, claimedLat, claimedLng);
    if (distanceKm > MAX_GPS_DISTANCE_KM) {
      return { status: 'rejected', reason: `This photo's location is about ${Math.round(distanceKm)}km from where you're reporting — too far to be the same event.` };
    }
    gpsPassed = true;
  }

  return { status: (timestampPassed || gpsPassed) ? 'verified' : 'unverified' };
}

// Runs on every boot, not just first startup, so upgrading an existing
// deployment (with data already in the `db_data` volume) still gets the new
// `users` table and `reports.user_id` column — init.sql only runs once, on a
// fresh volume.
async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`ALTER TABLE reports ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE SET NULL`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_filename TEXT`);
  await pool.query(`ALTER TABLE reports ADD COLUMN IF NOT EXISTS authenticity_status TEXT`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS likes (
      id SERIAL PRIMARY KEY,
      report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (report_id, user_id)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS quest_completions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      quest_key TEXT NOT NULL,
      quest_date DATE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (user_id, quest_key, quest_date)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS report_flags (
      id SERIAL PRIMARY KEY,
      report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (report_id, user_id)
    )
  `);
}

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Log in required' });
  try {
    req.user = jwt.verify(token, JWT_SECRET || 'dev-secret-change-me');
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Session expired — log in again' });
  }
}

// Doesn't reject unauthenticated requests, but attaches req.user when a
// valid token is present — lets public GET endpoints report per-viewer
// state (e.g. "did I already like this") without requiring login to look.
function optionalAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (token) {
    try {
      req.user = jwt.verify(token, JWT_SECRET || 'dev-secret-change-me');
    } catch (err) {
      // invalid/expired token on an optional route — treat as anonymous
    }
  }
  next();
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.jpg';
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
  fileFilter: (req, file, cb) => {
    if (/^image\//.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only image uploads are supported in this prototype'));
  }
});

const app = express();
app.use(express.json());
app.use('/uploads', express.static(UPLOAD_DIR));
// extensions: ['html'] lets /report resolve to frontend/report.html etc,
// so the address bar never shows the .html suffix. The literal *.html URLs
// still work too (it's a fallback, not a rewrite), so no links break.
app.use(express.static(path.join(__dirname, 'frontend'), { extensions: ['html'] }));

// --- Accounts ---

app.post('/api/auth/signup', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !username.trim() || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING id, username`,
      [username.trim(), passwordHash]
    );
    const user = rows[0];
    const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET || 'dev-secret-change-me', { expiresIn: '30d' });
    res.status(201).json({ token, user });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That username is already taken' });
    console.error(err);
    res.status(500).json({ error: 'Failed to create account' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }
    const { rows } = await pool.query(
      'SELECT id, username, password_hash FROM users WHERE username = $1',
      [username.trim()]
    );
    const user = rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'Incorrect username or password' });
    }
    const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET || 'dev-secret-change-me', { expiresIn: '30d' });
    res.json({ token, user: { id: user.id, username: user.username } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to log in' });
  }
});

// Small, computed set of badges rather than a persisted achievements table —
// each one is just a threshold on stats we already track, re-evaluated on
// every request. Easy to extend once there's a real list to design against.
function computeAchievements(stats) {
  return [
    { key: 'first_report', icon: '🌤️', label: 'First Report', description: 'Post your first weather report', achieved: stats.report_count >= 1 },
    { key: 'first_to_scene', icon: '🥇', label: 'First to the Scene', description: 'Be first to report a weather event', achieved: stats.first_report_count >= 1 },
    { key: 'storm_chaser', icon: '⛈️', label: 'Storm Chaser', description: 'Report a storm', achieved: stats.storm_count >= 1 },
    { key: 'photographer', icon: '📸', label: 'Photographer', description: 'Upload 5 or more photos', achieved: stats.photo_count >= 5 },
    { key: 'century_club', icon: '💯', label: 'Century Club', description: 'Earn 100 or more points', achieved: stats.total_points >= 100 },
  ];
}

app.get('/api/me', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT id, username, avatar_filename FROM users WHERE id = $1', [req.user.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const { rows: statRows } = await pool.query(
      `SELECT
         COUNT(*)::int AS report_count,
         COALESCE(SUM(points), 0)::int AS total_points,
         SUM(CASE WHEN is_first_report THEN 1 ELSE 0 END)::int AS first_report_count,
         SUM(CASE WHEN image_filename IS NOT NULL THEN 1 ELSE 0 END)::int AS photo_count,
         SUM(CASE WHEN weather_tag = 'storm' THEN 1 ELSE 0 END)::int AS storm_count
       FROM reports WHERE user_id = $1`,
      [req.user.id]
    );
    const stats = statRows[0];

    res.json({ ...rows[0], stats, achievements: computeAchievements(stats) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load profile' });
  }
});

app.patch('/api/me', requireAuth, async (req, res) => {
  try {
    const { username } = req.body;
    if (!username || !username.trim()) {
      return res.status(400).json({ error: 'Username is required' });
    }
    const cleanUsername = username.trim();
    if (cleanUsername.length > 40) {
      return res.status(400).json({ error: 'Username must be 40 characters or fewer' });
    }
    const { rows } = await pool.query(
      'UPDATE users SET username = $1 WHERE id = $2 RETURNING id, username, avatar_filename',
      [cleanUsername, req.user.id]
    );
    const user = rows[0];
    // Re-sign the token — the old one still carries the pre-rename username,
    // and requests (e.g. posting a report) trust the token's claims rather
    // than re-reading the DB on every call.
    const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET || 'dev-secret-change-me', { expiresIn: '30d' });
    res.json({ token, user });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That username is already taken' });
    console.error(err);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

app.post('/api/me/avatar', requireAuth, upload.single('avatar'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image uploaded' });
  try {
    const { rows } = await pool.query('SELECT avatar_filename FROM users WHERE id = $1', [req.user.id]);
    const oldFilename = rows[0] && rows[0].avatar_filename;
    await pool.query('UPDATE users SET avatar_filename = $1 WHERE id = $2', [req.file.filename, req.user.id]);
    if (oldFilename) fs.unlink(path.join(UPLOAD_DIR, oldFilename), () => {});
    res.json({ avatar_filename: req.file.filename });
  } catch (err) {
    fs.unlink(req.file.path, () => {});
    console.error(err);
    res.status(500).json({ error: 'Failed to update profile picture' });
  }
});

app.get('/api/me/reports', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, lat, lng, note, weather_tag, image_filename, reporter_name, likes, points, is_first_report, authenticity_status, created_at
       FROM reports WHERE user_id = $1 AND image_filename IS NOT NULL ORDER BY created_at DESC`,
      [req.user.id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load your gallery' });
  }
});

// The "liked posts" album — every post the viewer has liked, including
// their own (liking your own post is allowed, and it should still show up
// here; it's a separate album from "posts I've made", not a subset of it).
app.get('/api/me/liked', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT r.id, r.weather_tag, r.image_filename, r.reporter_name, r.likes, r.points, r.authenticity_status, r.created_at
       FROM reports r
       JOIN likes l ON l.report_id = r.id
       WHERE l.user_id = $1 AND r.image_filename IS NOT NULL
       ORDER BY l.created_at DESC`,
      [req.user.id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load liked posts' });
  }
});

// --- Points / first-to-report scoring ---
// Deliberately simple for the prototype: a report counts as "first to
// report" a weather event if no other report with the same weather_tag
// exists within FIRST_REPORT_RADIUS_DEG and FIRST_REPORT_WINDOW_MIN. This is
// a stand-in for real event clustering, tuned so 2-3 testers spread across a
// city will realistically trigger it.
const BASE_POINTS = 10;
const PHOTO_BONUS = 5;
const FIRST_REPORT_BONUS = 20;
const FIRST_REPORT_WINDOW_MIN = 15;
const FIRST_REPORT_RADIUS_DEG = 0.05; // ~5km at mid-latitudes

async function scoreReport(client, { lat, lng, weatherTag, hasPhoto }) {
  const { rows } = await client.query(
    `SELECT 1 FROM reports
     WHERE weather_tag = $1
       AND created_at > now() - interval '${FIRST_REPORT_WINDOW_MIN} minutes'
       AND ABS(lat - $2) < $3 AND ABS(lng - $4) < $3
     LIMIT 1`,
    [weatherTag, lat, lng, FIRST_REPORT_RADIUS_DEG]
  );
  const isFirst = rows.length === 0;
  let points = BASE_POINTS;
  if (hasPhoto) points += PHOTO_BONUS;
  if (isFirst) points += FIRST_REPORT_BONUS;
  return { points, isFirst };
}

// --- Daily quests ---
// A fixed pool of quest templates; each day a deterministic, date-seeded
// pick of DAILY_QUEST_COUNT of them becomes "today's quests" — the same set
// for every user, stable across requests, with nothing stored in the DB to
// say which quests are active today (it's just a function of the date).
// `check` is evaluated against a report at the moment it's submitted; hours
// are UTC (containers default to UTC, so this avoids per-server-timezone
// drift rather than trying to track each user's local time).
const DAILY_QUEST_COUNT = 3;
const QUEST_POOL = [
  { key: 'morning_report', icon: '🌅', label: 'Early Bird', description: 'Post a report before 9am', bonus: 15, check: (r) => r.createdAt.getUTCHours() < 9 },
  { key: 'evening_report', icon: '🌆', label: 'Night Owl', description: 'Post a report after 8pm', bonus: 15, check: (r) => r.createdAt.getUTCHours() >= 20 },
  { key: 'report_rain', icon: '🌧️', label: 'Rain Watch', description: 'Report rain', bonus: 10, check: (r) => r.weatherTag === 'rain' },
  { key: 'report_storm', icon: '⛈️', label: 'Storm Alert', description: 'Report a storm', bonus: 15, check: (r) => r.weatherTag === 'storm' },
  { key: 'report_snow', icon: '❄️', label: 'Snow Day', description: 'Report snow', bonus: 15, check: (r) => r.weatherTag === 'snow' },
  { key: 'photo_report', icon: '📸', label: 'Say Cheese', description: 'Post a report with a photo', bonus: 10, check: (r) => Boolean(r.hasPhoto) },
  { key: 'note_report', icon: '📝', label: 'Storyteller', description: 'Post a report with a note', bonus: 5, check: (r) => Boolean(r.hasNote) },
];

function todayDateString() {
  return new Date().toISOString().slice(0, 10); // UTC calendar date, e.g. "2026-08-19"
}

// Small deterministic PRNG seeded from the date string, so "today's quests"
// come out identical on every request without persisting a selection.
function questsForDate(dateStr, count) {
  let seed = 0;
  for (let i = 0; i < dateStr.length; i++) seed = (seed * 31 + dateStr.charCodeAt(i)) >>> 0;
  const pool = [...QUEST_POOL];
  const picked = [];
  for (let i = 0; i < count && pool.length > 0; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    const idx = seed % pool.length;
    picked.push(pool.splice(idx, 1)[0]);
  }
  return picked;
}

app.get('/api/quests', requireAuth, async (req, res) => {
  try {
    const dateStr = todayDateString();
    const todaysQuests = questsForDate(dateStr, DAILY_QUEST_COUNT);
    const { rows } = await pool.query(
      'SELECT quest_key FROM quest_completions WHERE user_id = $1 AND quest_date = $2',
      [req.user.id, dateStr]
    );
    const completedKeys = new Set(rows.map((r) => r.quest_key));
    res.json({
      date: dateStr,
      quests: todaysQuests.map(({ key, icon, label, description, bonus }) => ({
        key, icon, label, description, bonus, completed: completedKeys.has(key),
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load quests' });
  }
});

// --- Reports ---

// The map is meant to show current conditions, not a permanent archive —
// reports age off it after a day. They're still reachable everywhere else
// (Explore, My gallery, direct /photo?id= links, the leaderboard) since
// none of those query this endpoint.
app.get('/api/reports', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, lat, lng, note, weather_tag, image_filename, reporter_name, likes, points, is_first_report, authenticity_status, created_at
       FROM reports WHERE created_at > now() - interval '1 day' ORDER BY created_at DESC LIMIT 500`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load reports' });
  }
});

// Groups by account when there is one (user_id), falling back to the typed
// reporter_name for legacy reports predating accounts — otherwise every
// old anonymous post would collide on a shared null user_id.
function posterKey(r) {
  return r.user_id !== null && r.user_id !== undefined ? `u${r.user_id}` : `n:${r.reporter_name}`;
}

// Random order, then a single pass that swaps any post sitting next to
// another post from the same person with a later post from someone else.
// With very few distinct posters (e.g. only 2 accounts, one much more
// active than the other) a full run can become unavoidable — this just
// does the best it can rather than forcing an artificial pattern.
function declusterByPoster(rows) {
  const shuffled = [...rows];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  for (let i = 1; i < shuffled.length; i++) {
    if (posterKey(shuffled[i]) === posterKey(shuffled[i - 1])) {
      let swapWith = -1;
      for (let j = i + 1; j < shuffled.length; j++) {
        if (posterKey(shuffled[j]) !== posterKey(shuffled[i - 1])) {
          swapWith = j;
          break;
        }
      }
      if (swapWith !== -1) {
        [shuffled[i], shuffled[swapWith]] = [shuffled[swapWith], shuffled[i]];
      }
    }
  }
  return shuffled;
}

// Public Pinterest-style feed of every user's photos, shuffled so the same
// person's posts don't cluster together.
app.get('/api/explore', optionalAuth, async (req, res) => {
  try {
    const params = [];
    let where = 'WHERE image_filename IS NOT NULL';
    if (req.user) {
      // IS DISTINCT FROM (not !=) so legacy reports with no user_id still
      // show up — a plain != would silently drop every NULL row too.
      params.push(req.user.id);
      where += ` AND user_id IS DISTINCT FROM $${params.length}`;
    }
    const { rows } = await pool.query(
      `SELECT id, weather_tag, image_filename, reporter_name, user_id, likes, points, authenticity_status, created_at
       FROM reports ${where} ORDER BY created_at DESC LIMIT 300`,
      params
    );
    res.json(declusterByPoster(rows));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load explore feed' });
  }
});

app.get('/api/leaderboard', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT reporter_name,
              SUM(points)::int AS total_points,
              COUNT(*)::int AS report_count,
              SUM(CASE WHEN is_first_report THEN 1 ELSE 0 END)::int AS first_report_count
       FROM reports
       GROUP BY reporter_name
       ORDER BY total_points DESC, report_count DESC
       LIMIT 20`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load leaderboard' });
  }
});

app.get('/api/reports/:id', optionalAuth, async (req, res) => {
  try {
    const reportId = Number(req.params.id);
    const reportResult = await pool.query('SELECT * FROM reports WHERE id = $1', [reportId]);
    if (reportResult.rows.length === 0) return res.status(404).json({ error: 'Report not found' });

    const commentsResult = await pool.query(
      'SELECT id, author_name, text, created_at FROM comments WHERE report_id = $1 ORDER BY created_at ASC',
      [reportId]
    );

    let likedByMe = false;
    let flaggedByMe = false;
    if (req.user) {
      const likeCheck = await pool.query(
        'SELECT 1 FROM likes WHERE report_id = $1 AND user_id = $2',
        [reportId, req.user.id]
      );
      likedByMe = likeCheck.rows.length > 0;
      const flagCheck = await pool.query(
        'SELECT 1 FROM report_flags WHERE report_id = $1 AND user_id = $2',
        [reportId, req.user.id]
      );
      flaggedByMe = flagCheck.rows.length > 0;
    }

    res.json({ ...reportResult.rows[0], comments: commentsResult.rows, liked_by_me: likedByMe, flagged_by_me: flaggedByMe });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load report' });
  }
});

app.post('/api/reports', requireAuth, upload.single('image'), async (req, res) => {
  const { lat, lng, note, weather_tag } = req.body;
  if (lat === undefined || lng === undefined) {
    return res.status(400).json({ error: 'Location is required' });
  }
  const imageFilename = req.file ? req.file.filename : null;
  const weatherTag = weather_tag || 'other';
  const latNum = Number(lat);
  const lngNum = Number(lng);

  let authenticityStatus = null;
  if (req.file) {
    // Cheap and local — runs before the paid Claude call below so a photo
    // that's already going to be rejected doesn't burn an API call first.
    let authenticity;
    try {
      authenticity = await verifyPhotoAuthenticity(req.file.path, latNum, lngNum);
    } catch (err) {
      console.error('Photo authenticity check failed:', err);
      authenticity = { status: 'unverified' }; // don't fail the submission over a parsing bug
    }
    if (authenticity.status === 'rejected') {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: authenticity.reason });
    }
    authenticityStatus = authenticity.status;
  }

  // Verify the photo actually shows the reported condition before it ever
  // reaches the database — done outside the DB transaction since it's a
  // multi-second external API call, not something that should hold a
  // pooled connection open.
  if (req.file && SUPPORTED_VERIFY_MIME_TYPES.includes(req.file.mimetype)) {
    let verdict;
    try {
      verdict = await verifyPhotoMatchesWeather(req.file.path, req.file.mimetype, weatherTag);
    } catch (err) {
      console.error('Photo verification failed:', err);
      fs.unlink(req.file.path, () => {});
      return res.status(502).json({ error: 'Could not verify the photo right now — please try again' });
    }
    if (!verdict.matches) {
      fs.unlink(req.file.path, () => {});
      const description = WEATHER_TAG_DESCRIPTIONS[weatherTag] || weatherTag;
      return res.status(400).json({
        error: `This photo doesn't look like it shows ${description}. ${verdict.reason || ''}`.trim(),
      });
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Locks out concurrent inserts with the same tag/area for the duration of
    // this transaction so two simultaneous submissions can't both win the
    // first-to-report bonus.
    await client.query('LOCK TABLE reports IN SHARE ROW EXCLUSIVE MODE');
    const { points, isFirst } = await scoreReport(client, {
      lat: latNum,
      lng: lngNum,
      weatherTag,
      hasPhoto: Boolean(imageFilename)
    });

    // Fold in any daily quest bonuses this report satisfies. Checked and
    // recorded inside the same transaction so a quest can't be double-paid
    // by two near-simultaneous submissions — the UNIQUE constraint on
    // quest_completions plus ON CONFLICT DO NOTHING makes the second insert
    // a no-op instead of a duplicate reward.
    const dateStr = todayDateString();
    const reportForQuestCheck = {
      weatherTag,
      hasPhoto: Boolean(imageFilename),
      hasNote: Boolean(note && note.trim()),
      createdAt: new Date(),
    };
    let questBonus = 0;
    const completedQuests = [];
    for (const quest of questsForDate(dateStr, DAILY_QUEST_COUNT)) {
      if (!quest.check(reportForQuestCheck)) continue;
      const insertResult = await client.query(
        `INSERT INTO quest_completions (user_id, quest_key, quest_date) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, quest_key, quest_date) DO NOTHING`,
        [req.user.id, quest.key, dateStr]
      );
      if (insertResult.rowCount > 0) {
        questBonus += quest.bonus;
        completedQuests.push({ key: quest.key, icon: quest.icon, label: quest.label, bonus: quest.bonus });
      }
    }

    const { rows } = await client.query(
      `INSERT INTO reports (lat, lng, note, weather_tag, image_filename, reporter_name, user_id, points, is_first_report, authenticity_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [
        latNum,
        lngNum,
        note || null,
        weatherTag,
        imageFilename,
        req.user.username,
        req.user.id,
        points + questBonus,
        isFirst,
        authenticityStatus
      ]
    );
    await client.query('COMMIT');
    res.status(201).json({ ...rows[0], quests_completed: completedQuests });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Failed to create report' });
  } finally {
    client.release();
  }
});

app.post('/api/reports/:id/like', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const reportId = Number(req.params.id);

    await client.query('BEGIN');
    // ON CONFLICT DO NOTHING (backed by the UNIQUE(report_id, user_id)
    // constraint) is what actually enforces "once per user" — a second
    // attempt just inserts zero rows instead of erroring.
    const insertResult = await client.query(
      `INSERT INTO likes (report_id, user_id) VALUES ($1, $2)
       ON CONFLICT (report_id, user_id) DO NOTHING`,
      [reportId, req.user.id]
    );
    const alreadyLiked = insertResult.rowCount === 0;

    const { rows } = alreadyLiked
      ? await client.query('SELECT likes FROM reports WHERE id = $1', [reportId])
      : await client.query('UPDATE reports SET likes = likes + 1 WHERE id = $1 RETURNING likes', [reportId]);

    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Report not found' });
    }
    await client.query('COMMIT');
    res.json({ likes: rows[0].likes, already_liked: alreadyLiked });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Failed to like report' });
  } finally {
    client.release();
  }
});

// Lets any logged-in user flag a report as suspicious (photo-of-a-photo,
// AI-verification bypass, etc.) — the automated checks catch what they can,
// this catches what a human notices. One flag per user per report, same
// ON CONFLICT DO NOTHING idempotency as likes. Counts aren't shown publicly
// (avoids turning this into a pile-on/harassment vector); see
// GET /api/admin/flagged-reports for reviewing them.
app.post('/api/reports/:id/flag', requireAuth, async (req, res) => {
  try {
    const reportId = Number(req.params.id);
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim().slice(0, 240) || null : null;

    const insertResult = await pool.query(
      `INSERT INTO report_flags (report_id, user_id, reason) VALUES ($1, $2, $3)
       ON CONFLICT (report_id, user_id) DO NOTHING`,
      [reportId, req.user.id, reason]
    );
    if (insertResult.rowCount === 0) {
      return res.json({ flagged: true, already_flagged: true });
    }
    const reportCheck = await pool.query('SELECT id FROM reports WHERE id = $1', [reportId]);
    if (reportCheck.rows.length === 0) return res.status(404).json({ error: 'Report not found' });
    res.json({ flagged: true, already_flagged: false });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to flag report' });
  }
});

// Simple shared-secret gate rather than a full admin-role system — good
// enough for a small-testers app with one developer reviewing flags.
// Disabled entirely (always 403) unless ADMIN_SECRET is set in .env.
const ADMIN_SECRET = process.env.ADMIN_SECRET;
app.get('/api/admin/flagged-reports', async (req, res) => {
  if (!ADMIN_SECRET || req.query.secret !== ADMIN_SECRET) {
    return res.status(403).json({ error: 'Not authorized' });
  }
  try {
    const { rows } = await pool.query(`
      SELECT r.*, COUNT(f.id)::int AS flag_count,
             json_agg(json_build_object('reason', f.reason, 'flagged_at', f.created_at) ORDER BY f.created_at DESC) AS flags
      FROM reports r
      JOIN report_flags f ON f.report_id = r.id
      GROUP BY r.id
      ORDER BY flag_count DESC, MAX(f.created_at) DESC
    `);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load flagged reports' });
  }
});

// --- Comments ---

app.post('/api/reports/:id/comments', async (req, res) => {
  try {
    const { text, author_name } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: 'Comment text is required' });
    const { rows } = await pool.query(
      `INSERT INTO comments (report_id, author_name, text)
       VALUES ($1, $2, $3) RETURNING *`,
      [Number(req.params.id), author_name || 'Anonymous', text.trim()]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add comment' });
  }
});

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

// Catches multer errors (bad file type, file too large, etc.) and anything
// else that slips past a route's own try/catch, so the client always gets a
// clear JSON error instead of a generic crash.
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err.message);
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: `Upload problem: ${err.message}` });
  }
  res.status(500).json({ error: err.message || 'Unexpected server error' });
});

ensureSchema()
  .then(() => app.listen(PORT, () => console.log(`Weather prototype backend listening on port ${PORT}`)))
  .catch((err) => {
    console.error('Failed to prepare database schema:', err);
    process.exit(1);
  });
