import express from 'express';
import pg from 'pg';
import { createHmac } from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import multer from 'multer';

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.json({ limit: '1mb' }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
});

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID;
const MAX_CAPTION_LENGTH = 200;
const MAX_POSTS_PER_USER = 2;
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp'];

const ADMIN_IDS = (process.env.ADMIN_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => Number(s))
  .filter((n) => Number.isFinite(n));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME.includes(file.mimetype)) {
      return cb(new Error('Недопустимый тип файла. Разрешены JPG, PNG, WebP'));
    }
    cb(null, true);
  },
});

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

async function tryAuthenticate(req) {
  const authHeader = req.headers.authorization || '';
  const [authType, authData] = authHeader.split(' ');
  if (authType !== 'tma' || !authData) return null;

  try {
    const user = validateInitData(authData, BOT_TOKEN);
    return {
      userId: user.id,
      userName: (user.first_name || 'Anonymous').slice(0, 64),
      isAdmin: ADMIN_IDS.includes(user.id),
    };
  } catch (e) {
    return null;
  }
}

async function authMiddleware(req, res, next) {
  const auth = await tryAuthenticate(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  req.userId = auth.userId;
  req.userName = auth.userName;
  req.isAdmin = auth.isAdmin;

  if (!req.isAdmin) {
    try {
      const { rows } = await pool.query(
        'SELECT user_id FROM banned_users WHERE user_id = $1',
        [req.userId]
      );
      if (rows.length > 0) {
        return res.status(403).json({ error: 'Вы забанены и не можете пользоваться приложением', code: 'BANNED' });
      }
    } catch (e) {
      console.error('Ban check error:', e);
      return res.status(500).json({ error: 'Ошибка базы данных' });
    }
  }

  next();
}

function sanitizeCaption(caption) {
  if (typeof caption !== 'string') return '';
  return caption.trim().slice(0, MAX_CAPTION_LENGTH);
}

// ---------- Лента ----------
app.get('/api/posts', async (req, res) => {
  try {
    const auth = await tryAuthenticate(req);
    const userId = auth?.userId ?? 0;

    const { rows } = await pool.query(
      `
      SELECT p.*,
             COUNT(l.id)::int AS likes_count,
             EXISTS (
               SELECT 1 FROM likes ml
               WHERE ml.post_id = p.id AND ml.voter_id = $1
             ) AS liked_by_me
      FROM posts p
      LEFT JOIN likes l ON p.id = l.post_id
      WHERE p.user_id NOT IN (SELECT user_id FROM banned_users)
      GROUP BY p.id
      ORDER BY p.created_at DESC
      `,
      [userId]
    );

    res.json(rows);
  } catch (e) {
    console.error('GET /api/posts error:', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

app.post('/api/posts', authMiddleware, async (req, res) => {
  const photo_url = typeof req.body.photo_url === 'string' ? req.body.photo_url.trim() : '';
  const caption = sanitizeCaption(req.body.caption);

  if (!photo_url || !caption) {
    return res.status(400).json({ error: 'photo_url и caption обязательны' });
  }
  if (caption.length > MAX_CAPTION_LENGTH) {
    return res.status(400).json({ error: `Подпись слишком длинная (макс. ${MAX_CAPTION_LENGTH})` });
  }

  try {
    const { rows: countRows } = await pool.query(
      'SELECT COUNT(*)::int AS count FROM posts WHERE user_id = $1',
      [req.userId]
    );
    if (countRows[0].count >= MAX_POSTS_PER_USER) {
      return res.status(409).json({
        error: `Можно опубликовать не более ${MAX_POSTS_PER_USER} афиш. Удалите старую, чтобы добавить новую.`,
        code: 'POST_LIMIT',
      });
    }

    const { rows } = await pool.query(
      'INSERT INTO posts (user_id, user_name, photo_url, caption) VALUES ($1, $2, $3, $4) RETURNING *',
      [req.userId, req.userName, photo_url, caption]
    );
    res.status(201).json(rows[0]);
  } catch (e) {
    console.error('POST /api/posts error:', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

// ---------- Удаление поста админом ----------
app.delete('/api/posts/:id', authMiddleware, async (req, res) => {
  if (!req.isAdmin) {
    return res.status(403).json({ error: 'Только администратор может удалять посты', code: 'NOT_ADMIN' });
  }

  const postId = Number(req.params.id);
  if (!Number.isInteger(postId) || postId <= 0) {
    return res.status(400).json({ error: 'Некорректный ID поста' });
  }

  try {
    await pool.query('DELETE FROM likes WHERE post_id = $1', [postId]);
    const { rowCount } = await pool.query('DELETE FROM posts WHERE id = $1', [postId]);
    if (rowCount === 0) {
      return res.status(404).json({ error: 'Пост не найден' });
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('DELETE /api/posts/:id error:', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

// ---------- Лайки ----------
app.post('/api/like', authMiddleware, async (req, res) => {
  const postId = Number(req.body.postId);
  if (!Number.isInteger(postId) || postId <= 0) {
    return res.status(400).json({ error: 'Некорректный postId' });
  }

  try {
    const { rows: countRows } = await pool.query(
      'SELECT COUNT(*)::int AS count FROM likes WHERE voter_id = $1',
      [req.userId]
    );
    if (countRows[0].count >= 3) {
      return res.status(429).json({ error: 'Лимит лайков исчерпан (макс. 3)', code: 'LIKE_LIMIT' });
    }

    const { rows: postRows } = await pool.query('SELECT id FROM posts WHERE id = $1', [postId]);
    if (postRows.length === 0) {
      return res.status(404).json({ error: 'Пост не найден' });
    }

    await pool.query(
      'INSERT INTO likes (voter_id, post_id) VALUES ($1, $2)',
      [req.userId, postId]
    );
    res.json({ ok: true });
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ error: 'Вы уже лайкали этот пост', code: 'ALREADY_LIKED' });
    }
    console.error('POST /api/like error:', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

// ---------- Профиль ----------
app.get('/api/me', authMiddleware, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS used FROM likes WHERE voter_id = $1',
      [req.userId]
    );
    const { rows: postRows } = await pool.query(
      'SELECT COUNT(*)::int AS count FROM posts WHERE user_id = $1',
      [req.userId]
    );
    res.json({
      used: rows[0].used,
      remaining: Math.max(0, 3 - rows[0].used),
      postsCount: postRows[0].count,
      maxPosts: MAX_POSTS_PER_USER,
      isAdmin: req.isAdmin,
    });
  } catch (e) {
    console.error('GET /api/me error:', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

// ---------- Загрузка фото ----------
import sharp from 'sharp';

async function uploadPhotoToChannel(buffer, filename, mimetype) {
  // Проверяем размеры и при необходимости уменьшаем
  let processedBuffer = buffer;
  try {
    const metadata = await sharp(buffer).metadata();
    const width = metadata.width || 0;
    const height = metadata.height || 0;

    // Лимиты Telegram: сумма width+height <= 10000, соотношение <= 20
    const needsResize = (width + height > 10000) || (Math.max(width, height) / Math.min(width, height) > 20);

    if (needsResize) {
      console.log(`Resizing image ${width}x${height} to fit Telegram limits`);
      processedBuffer = await sharp(buffer)
        .resize({
          width: 2000,
          height: 2000,
          fit: 'inside',      // сохраняет пропорции, вписывает в 2000x2000
          withoutEnlargement: true,
        })
        .jpeg({ quality: 85 })
        .toBuffer();
    }
  } catch (e) {
    console.warn('Image metadata check failed, sending original:', e.message);
    // Если sharp не смог обработать — отправляем как есть, Telegram сам вернёт ошибку
  }

  const formData = new FormData();
  formData.append('chat_id', CHANNEL_ID);
  formData.append('photo', new Blob([processedBuffer], { type: mimetype }), filename);

  const sendRes = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`,
    { method: 'POST', body: formData }
  );

  const sendData = await sendRes.json();
  if (!sendData.ok) {
    throw new Error(`sendPhoto failed: ${sendData.description}`);
  }

  const photos = sendData.result.photo;
  const largest = photos[photos.length - 1];
  const fileId = largest.file_id;

  const fileRes = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${fileId}`
  );
  const fileData = await fileRes.json();
  if (!fileData.ok) {
    throw new Error(`getFile failed: ${fileData.description}`);
  }

  const filePath = fileData.result.file_path;
  return `https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`;
}

app.post('/api/upload', authMiddleware, upload.single('photo'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Файл не передан' });
  }

  try {
    const photoUrl = await uploadPhotoToChannel(
      req.file.buffer,
      req.file.originalname || 'photo.jpg',
      req.file.mimetype
    );
    res.json({ photo_url: photoUrl });
  } catch (e) {
    console.error('Upload error:', e);
    res.status(500).json({ error: 'Ошибка загрузки фото' });
  }
});

// ---------- Админские эндпоинты ----------
app.post('/api/admin/ban', authMiddleware, async (req, res) => {
  if (!req.isAdmin) {
    return res.status(403).json({ error: 'Только администратор может банить', code: 'NOT_ADMIN' });
  }

  const userId = Number(req.body.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    return res.status(400).json({ error: 'Некорректный userId' });
  }
  if (ADMIN_IDS.includes(userId)) {
    return res.status(400).json({ error: 'Нельзя забанить администратора' });
  }

  try {
    const { rows: userRows } = await pool.query(
      'SELECT user_name FROM posts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
      [userId]
    );
    const userName = userRows[0]?.user_name || 'Unknown';

    const postIdsResult = await pool.query(
      'SELECT id FROM posts WHERE user_id = $1',
      [userId]
    );
    const postIds = postIdsResult.rows.map((r) => r.id);

    if (postIds.length > 0) {
      await pool.query('DELETE FROM likes WHERE post_id = ANY($1::int[])', [postIds]);
    }
    const { rowCount } = await pool.query('DELETE FROM posts WHERE user_id = $1', [userId]);
    await pool.query('DELETE FROM likes WHERE voter_id = $1', [userId]);

    await pool.query(
      'INSERT INTO banned_users (user_id, user_name) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING',
      [userId, userName]
    );

    res.json({ ok: true, deletedPosts: rowCount });
  } catch (e) {
    console.error('POST /api/admin/ban error:', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

app.post('/api/admin/unban', authMiddleware, async (req, res) => {
  if (!req.isAdmin) {
    return res.status(403).json({ error: 'Только администратор может разбанить', code: 'NOT_ADMIN' });
  }

  const userId = Number(req.body.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    return res.status(400).json({ error: 'Некорректный userId' });
  }

  try {
    const { rowCount } = await pool.query(
      'DELETE FROM banned_users WHERE user_id = $1',
      [userId]
    );
    if (rowCount === 0) {
      return res.status(404).json({ error: 'Пользователь не в бане' });
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('POST /api/admin/unban error:', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

app.get('/api/admin/bans', authMiddleware, async (req, res) => {
  if (!req.isAdmin) {
    return res.status(403).json({ error: 'Только администратор может просматривать баны', code: 'NOT_ADMIN' });
  }

  try {
    const { rows } = await pool.query(
      'SELECT user_id, user_name, banned_at FROM banned_users ORDER BY banned_at DESC'
    );
    res.json(rows);
  } catch (e) {
    console.error('GET /api/admin/bans error:', e);
    res.status(500).json({ error: 'Ошибка базы данных' });
  }
});

// ---------- Health + статика ----------
app.get('/healthz', (req, res) => res.send('ok'));

app.use(express.static(path.join(__dirname, 'public')));

app.get('/{*splat}', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'Файл слишком большой (макс. 10 МБ)' });
    }
    return res.status(400).json({ error: err.message });
  }
  if (err) {
    console.error('Unhandled error:', err);
    return res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
  next();
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});