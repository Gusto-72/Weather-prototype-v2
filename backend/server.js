const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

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
app.use(express.static(path.join(__dirname, 'frontend')));

// --- Reports ---

app.get('/api/reports', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, lat, lng, note, weather_tag, image_filename, reporter_name, likes, created_at
       FROM reports ORDER BY created_at DESC LIMIT 500`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load reports' });
  }
});

app.get('/api/reports/:id', async (req, res) => {
  try {
    const reportId = Number(req.params.id);
    const reportResult = await pool.query('SELECT * FROM reports WHERE id = $1', [reportId]);
    if (reportResult.rows.length === 0) return res.status(404).json({ error: 'Report not found' });

    const commentsResult = await pool.query(
      'SELECT id, author_name, text, created_at FROM comments WHERE report_id = $1 ORDER BY created_at ASC',
      [reportId]
    );
    res.json({ ...reportResult.rows[0], comments: commentsResult.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load report' });
  }
});

app.post('/api/reports', upload.single('image'), async (req, res) => {
  try {
    const { lat, lng, note, weather_tag, reporter_name } = req.body;
    if (lat === undefined || lng === undefined) {
      return res.status(400).json({ error: 'Location is required' });
    }
    const imageFilename = req.file ? req.file.filename : null;
    const { rows } = await pool.query(
      `INSERT INTO reports (lat, lng, note, weather_tag, image_filename, reporter_name)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [
        Number(lat),
        Number(lng),
        note || null,
        weather_tag || 'other',
        imageFilename,
        reporter_name || 'Anonymous'
      ]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create report' });
  }
});

app.post('/api/reports/:id/like', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'UPDATE reports SET likes = likes + 1 WHERE id = $1 RETURNING likes',
      [Number(req.params.id)]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Report not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to like report' });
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

app.listen(PORT, () => console.log(`Weather prototype backend listening on port ${PORT}`));
