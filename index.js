import express from 'express';
import pg from 'pg';
import { createHmac } from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import multer from 'multer';
import { Readable } from 'stream';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID; // например @my_broadway_channel

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.json({ limit: '10mb' }));

// ---------- Подключение к Neon ----------
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
});

// ---------- Валидация initData (ручная, по алгоритму Telegram) ----------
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

// ---------- Middleware аутентификации ----------
async function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const [authType, authData] = authHeader.split(' ');

  if (authType !== 'tma' || !authData) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const user = validateInitData(authData, process.env.BOT_TOKEN);
    req.userId = user.id;
    req.userName = user.first_name || 'Anonymous';
    next();
  } catch (e) {
    return res.status(401).json({ error: e.message });
  }
}

// ---------- API ----------

// GET /api/posts — лента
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
    console.error('GET /api/posts error:', e);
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
    console.error('POST /api/posts error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/like — поставить лайк (максимум 3 на пользователя)
app.post('/api/like', authMiddleware, async (req, res) => {
  const { postId } = req.body;
  if (!postId) return res.status(400).json({ error: 'postId обязателен' });

  try {
    const { rows: countRows } = await pool.query(
      'SELECT COUNT(*)::int AS count FROM likes WHERE voter_id = $1',
      [req.userId]
    );
    if (countRows[0].count >= 3) {
      return res.status(403).json({ error: 'Лимит лайков исчерпан (макс. 3)' });
    }

    await pool.query(
      'INSERT INTO likes (voter_id, post_id) VALUES ($1, $2)',
      [req.userId, postId]
    );
    res.json({ ok: true });
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ error: 'Вы уже лайкали этот пост' });
    }
    console.error('POST /api/like error:', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/me — сколько лайков потратил пользователь
app.get('/api/me', authMiddleware, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS used FROM likes WHERE voter_id = $1',
      [req.userId]
    );
    res.json({ used: rows[0].used, remaining: 3 - rows[0].used });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Health check для Render
app.get('/healthz', (req, res) => res.send('ok'));

// ---------- Загрузка фото в Telegram-канал ----------
async function uploadPhotoToChannel(buffer, filename) {
  // 1. Отправляем фото в канал через sendPhoto
  const formData = new FormData();
  formData.append('chat_id', CHANNEL_ID);
  formData.append('photo', new Blob([buffer], { type: 'image/jpeg' }), filename);

  const sendRes = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`,
    { method: 'POST', body: formData }
  );

  const sendData = await sendRes.json();
  if (!sendData.ok) {
    throw new Error(`sendPhoto failed: ${sendData.description}`);
  }

  // 2. Извлекаем file_id фото наибольшего размера
  const photos = sendData.result.photo;
  const largest = photos[photos.length - 1];
  const fileId = largest.file_id;

  // 3. Получаем file_path через getFile
  const fileRes = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${fileId}`
  );
  const fileData = await fileRes.json();
  if (!fileData.ok) {
    throw new Error(`getFile failed: ${fileData.description}`);
  }

  const filePath = fileData.result.file_path;

  // 4. Собираем прямой URL
  return `https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`;
}

// POST /api/upload — загрузка фото в Telegram-канал
app.post('/api/upload', authMiddleware, upload.single('photo'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Файл не передан' });
  }

  try {
    const photoUrl = await uploadPhotoToChannel(req.file.buffer, req.file.originalname || 'photo.jpg');
    res.json({ photo_url: photoUrl });
  } catch (e) {
    console.error('Upload error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- Статика (фронтенд) ----------
app.use(express.static(path.join(__dirname, 'public')));

// SPA fallback
app.get('/{*splat}', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ---------- Запуск ----------
const PORT = process.env.PORT || 10000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});