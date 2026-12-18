// ============================================================
// Инициализация Telegram WebApp
// ============================================================
const tg = window.Telegram.WebApp;
tg.ready();
tg.expand();

const initDataRaw = tg.initData;
const tgUser = tg.initDataUnsafe?.user;

// URL вашего бэкенда на Render (замените на свой)
const API_BASE = 'https://ваш-сервис.onrender.com';

// ============================================================
// Состояние
// ============================================================
let pendingPhotoBlob = null;
let pendingPhotoName = '';

// ============================================================
// Утилиты
// ============================================================
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text ?? '';
  return div.innerHTML;
}

function showAlert(message) {
  if (tg.showAlert) {
    tg.showAlert(message);
  } else {
    alert(message);
  }
}

// ============================================================
// Загрузка ленты
// ============================================================
async function loadPosts() {
  const loadingEl = document.getElementById('loading');
  const galleryEl = document.getElementById('gallery');

  try {
    const res = await fetch(`${API_BASE}/api/posts`, {
      headers: { 'Authorization': `tma ${initDataRaw}` }
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const posts = await res.json();

    loadingEl.style.display = 'none';

    if (posts.length === 0) {
      galleryEl.innerHTML = '<div class="loading">Пока нет афиш. Будьте первым!</div>';
      return;
    }

    renderGallery(posts);
  } catch (e) {
    console.error(e);
    loadingEl.textContent = 'Не удалось загрузить ленту';
  }
}

// ============================================================
// Рендер галереи
// ============================================================
function renderGallery(posts) {
  const galleryEl = document.getElementById('gallery');

  galleryEl.innerHTML = posts.map(post => `
    <div class="poster-card" data-post-id="${post.id}">
      <div class="poster-image">
        <img src="${escapeHtml(post.photo_url)}" alt="Афиша" loading="lazy">
      </div>
      <div class="poster-plaque">
        <p class="poster-caption">${escapeHtml(post.caption)}</p>
        <div class="poster-footer">
          <span class="poster-author">${escapeHtml(post.user_name)}</span>
          <button class="like-btn" data-post-id="${post.id}">
            ❤️ <span class="like-count">${post.likes_count}</span>
          </button>
        </div>
      </div>
    </div>
  `).join('');

  // Вешаем обработчики на кнопки лайков
  galleryEl.querySelectorAll('.like-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const postId = parseInt(btn.dataset.postId, 10);
      likePost(postId, btn);
    });
  });
}

// ============================================================
// Лайк
// ============================================================
async function likePost(postId, btn) {
  btn.disabled = true;

  try {
    const res = await fetch(`${API_BASE}/api/like`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `tma ${initDataRaw}`
      },
      body: JSON.stringify({ postId })
    });

    if (res.ok) {
      // Обновляем счётчик локально, без полной перезагрузки
      const countEl = btn.querySelector('.like-count');
      countEl.textContent = parseInt(countEl.textContent, 10) + 1;
      btn.classList.add('liked');
    } else {
      const err = await res.json();
      showAlert(err.error || 'Ошибка');
      btn.disabled = false;
    }
  } catch (e) {
    console.error(e);
    showAlert('Ошибка сети');
    btn.disabled = false;
  }
}

// ============================================================
// Модальное окно: открытие/закрытие
// ============================================================
const modal = document.getElementById('modal');
const btnNewPost = document.getElementById('btn-new-post');
const btnCancel = document.getElementById('btn-cancel');
const btnSubmit = document.getElementById('btn-submit');
const btnPickPhoto = document.getElementById('btn-pick-photo');
const photoNameEl = document.getElementById('photo-name');
const captionInput = document.getElementById('caption-input');

btnNewPost.addEventListener('click', () => {
  modal.classList.remove('hidden');
});

btnCancel.addEventListener('click', () => {
  modal.classList.add('hidden');
  resetForm();
});

function resetForm() {
  pendingPhotoBlob = null;
  pendingPhotoName = '';
  photoNameEl.textContent = '';
  captionInput.value = '';
  btnSubmit.disabled = false;
}

// ============================================================
// Выбор фото через Telegram API
// ============================================================
btnPickPhoto.addEventListener('click', async () => {
  try {
    // Запрашиваем доступ к файлам (нужно для openFilePicker)
    const granted = await tg.requestWriteAccess();
    if (!granted) {
      showAlert('Нужно разрешить доступ к файлам');
      return;
    }

    const files = await tg.openFilePicker({
      allowMultiple: false,
      accept: ['image/jpeg', 'image/png', 'image/webp']
    });

    if (!files || files.length === 0) return;

    const file = files[0];
    pendingPhotoBlob = await file.getBlob();
    pendingPhotoName = file.name || 'photo.jpg';
    photoNameEl.textContent = pendingPhotoName;
  } catch (e) {
    console.error(e);
    showAlert('Не удалось выбрать фото');
  }
});

// ============================================================
// Отправка поста
// ============================================================
btnSubmit.addEventListener('click', async () => {
  const caption = captionInput.value.trim();

  if (!pendingPhotoBlob) {
    showAlert('Выберите фотографию');
    return;
  }
  if (!caption) {
    showAlert('Введите подпись');
    return;
  }

  btnSubmit.disabled = true;
  btnSubmit.textContent = 'Публикация…';

  try {
    const formData = new FormData();
    formData.append('photo', pendingPhotoBlob, pendingPhotoName);
    formData.append('caption', caption);
    formData.append('userName', tgUser?.first_name || 'Anonymous');

    const res = await fetch(`${API_BASE}/api/posts`, {
      method: 'POST',
      headers: {
        'Authorization': `tma ${initDataRaw}`
        // Content-Type НЕ указываем — fetch сам поставит boundary
      },
      body: formData
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }

    modal.classList.add('hidden');
    resetForm();
    await loadPosts();
  } catch (e) {
    console.error(e);
    showAlert(e.message || 'Ошибка публикации');
    btnSubmit.disabled = false;
    btnSubmit.textContent = 'Опубликовать';
  }
});

// ============================================================
// Старт
// ============================================================
loadPosts();