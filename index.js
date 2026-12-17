import express from 'express';
import pg from 'pg';

const { Pool } = pg;
const app = express();
app.use(express.json());

// Подключение к Neon
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const BOT_TOKEN = process.env.BOT_TOKEN;

import { createHmac } from 'crypto';

function validateInitData(initData, botToken) {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) throw new Error('Missing hash');
  params.delete('hash');

  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = createHmac('sha256', 'WebAppData')
    .update(botToken)
    .digest();

  const computedHash = createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  if (computedHash !== hash) throw new Error('Invalid signature');

  const authDate = parseInt(params.get('auth_date') ?? '0', 10);
  if (Date.now() / 1000 - authDate > 3600) throw new Error('Expired');

  const userParam = params.get('user');
  if (!userParam) throw new Error('Missing user');

  return JSON.parse(userParam);
}

async function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const [authType, authData] = authHeader.split(' ');

  if (authType !== 'tma' || !authData) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const user = validateInitData(authData, BOT_TOKEN);
    req.userId = user.id;
    req.userName = user.first_name || 'Anonymous';
    next();
  } catch (e) {
    return res.status(401).json({ error: e.message });
  }
}

// GET /api/posts — получить ленту
app.get('/api/posts', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT p.*, COUNT(l.id)::int AS likes_count
      FROM posts p
      LEFT JOIN likes l ON p.id = l.post_id
      GROUP BY p.id
      ORDER BY p.created_at DESC
    `);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/posts — создать пост
app.post('/api/posts', authMiddleware, async (req, res) => {
  const { photo_url, caption } = req.body;
  if (!photo_url || !caption) {
    return res.status(400).json({ error: 'photo_url и caption обязательны' });
  }

  try {
    const { rows } = await pool.query(
      'INSERT INTO posts (user_id, user_name, photo_url, caption) VALUES ($1, $2, $3, $4) RETURNING *',
      [req.userId, req.userName, photo_url, caption]
    );
    res.status(201).json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/like — поставить лайк (максимум 3 на пользователя)
app.post('/api/like', authMiddleware, async (req, res) => {
  const { postId } = req.body;

  try {
    // Проверка лимита лайков
    const { rows: countRows } = await pool.query(
      'SELECT COUNT(*)::int AS count FROM likes WHERE voter_id = $1',
      [req.userId]
    );
    if (countRows[0].count >= 3) {
      return res.status(403).json({ error: 'Лимит лайков исчерпан (макс. 3)' });
    }

    // Попытка вставить лайк (UNIQUE защищает от повторного)
    await pool.query(
      'INSERT INTO likes (voter_id, post_id) VALUES ($1, $2)',
      [req.userId, postId]
    );
    res.json({ ok: true });
  } catch (e) {
    if (e.code === '23505') { // уникальное ограничение
      return res.status(409).json({ error: 'Вы уже лайкали этот пост' });
    }
    res.status(500).json({ error: e.message });
  }
});

// Health check (для Render)
app.get('/healthz', (req, res) => res.send('ok'));

const PORT = process.env.PORT || 10000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});