const tg = window.Telegram.WebApp;
tg.ready();
tg.expand();

const initDataRaw = tg.initData;
const currentUser = tg.initDataUnsafe?.user || null;

const API_BASE = window.location.origin;
const MAX_CAPTION_LENGTH = 200;

let selectedPhotoBlob = null;
let isAdmin = false;

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function authHeaders(extra = {}) {
  return { Authorization: `tma ${initDataRaw}`, ...extra };
}

let cachedPosts = [];

document.addEventListener('DOMContentLoaded', async () => {
  const modal = document.getElementById('create-modal');
  if (modal) modal.classList.add('hidden');

  const userNameEl = document.getElementById('user-name');
  if (userNameEl) {
    userNameEl.textContent = currentUser?.first_name || '';
  }

  // Сначала узнаём права (isAdmin), потом рендерим ленту
  await loadMe();
  await loadPosts();

  const openBtn = document.getElementById('open-create-btn');
  if (openBtn) openBtn.addEventListener('click', openModal);

  const cancelBtn = document.getElementById('cancel-btn');
  if (cancelBtn) cancelBtn.addEventListener('click', closeModal);

  const pickBtn = document.getElementById('pick-photo-btn');
  if (pickBtn) pickBtn.addEventListener('click', pickPhoto);

  const publishBtn = document.getElementById('publish-btn');
  if (publishBtn) publishBtn.addEventListener('click', publishPost);

  const captionInput = document.getElementById('caption-input');
  if (captionInput) {
    captionInput.addEventListener('input', () => {
      updatePublishButton();
      updateCharCounter();
    });
  }
});

async function loadPosts() {
  const app = document.getElementById('app');
  if (!app) return;
  try {
    const res = await fetch(`${API_BASE}/api/posts`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    cachedPosts = await res.json();
    renderGallery(cachedPosts);
  } catch (e) {
    console.error('loadPosts failed:', e);
    app.innerHTML = `<div class="empty">Не удалось загрузить ленту.<br>Попробуйте позже.</div>`;
  }
}

async function loadMe() {
  try {
    const res = await fetch(`${API_BASE}/api/me`, {
      headers: authHeaders(),
    });
    if (!res.ok) return;
    const data = await res.json();
    const likesEl = document.getElementById('likes-left');
    if (likesEl) likesEl.textContent = `${data.remaining}/3`;
    if (data.isAdmin !== undefined) {
      isAdmin = data.isAdmin;
      // Если лента уже отрендерена — перерисовываем, чтобы появились крестики
      if (cachedPosts.length > 0) {
        renderGallery(cachedPosts);
      }
    }
  } catch (e) {
    console.warn('loadMe failed:', e);
  }
}

function updateCharCounter() {
  const captionInput = document.getElementById('caption-input');
  const charCount = document.getElementById('char-count');
  if (captionInput && charCount) {
    charCount.textContent = captionInput.value.length;
  }
}

function renderGallery(posts) {
  const app = document.getElementById('app');
  if (!app) return;
  if (!posts.length) {
    app.innerHTML = `<div class="empty">Пока нет афиш. Станьте первым!</div>`;
    return;
  }

  app.innerHTML = `
    <div class="gallery">
      ${posts
        .map(
          (post) => `
        <div class="poster-card" data-post-id="${post.id}">
          ${isAdmin ? `<button class="delete-btn" onclick="deletePost(${post.id})" title="Удалить">×</button>` : ''}
          <div class="poster-image">
            <img src="${escapeHtml(post.photo_url)}" alt="Афиша" loading="lazy">
          </div>
          <div class="poster-plaque">
            <p class="poster-caption">${escapeHtml(post.caption)}</p>
            <div class="poster-footer">
              <span class="poster-author">${escapeHtml(post.user_name)}</span>
              <button class="like-btn" onclick="likePost(${post.id}, this)">
                <span class="like-count">${post.likes_count}</span>
              </button>
            </div>
          </div>
        </div>
      `
        )
        .join('')}
    </div>
  `;
}

window.likePost = async function (postId, btn) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;

  try {
    const res = await fetch(`${API_BASE}/api/like`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ postId }),
    });

    if (res.ok) {
      btn.classList.add('liked');
      const countEl = btn.querySelector('.like-count');
      if (countEl) countEl.textContent = parseInt(countEl.textContent, 10) + 1;
      await loadMe();
    } else {
      const err = await res.json().catch(() => ({}));
      tg.showAlert(err.error || 'Ошибка');
    }
  } catch (e) {
    tg.showAlert('Ошибка сети');
  } finally {
    btn.disabled = false;
  }
};

window.deletePost = async function (postId) {
  if (!isAdmin) return;

  tg.showConfirm('Удалить эту афишу?', async (confirmed) => {
    if (!confirmed) return;

    try {
      const res = await fetch(`${API_BASE}/api/posts/${postId}`, {
        method: 'DELETE',
        headers: authHeaders(),
      });

      if (res.ok) {
        await loadPosts();
      } else {
        const err = await res.json().catch(() => ({}));
        tg.showAlert(err.error || 'Ошибка удаления');
      }
    } catch (e) {
      tg.showAlert('Ошибка сети');
    }
  });
};

function openModal() {
  const modal = document.getElementById('create-modal');
  if (modal) modal.classList.remove('hidden');
}

function closeModal() {
  const modal = document.getElementById('create-modal');
  if (modal) modal.classList.add('hidden');

  const captionInput = document.getElementById('caption-input');
  if (captionInput) captionInput.value = '';

  const preview = document.getElementById('photo-preview');
  if (preview) {
    preview.classList.add('hidden');
    preview.innerHTML = '';
  }

  selectedPhotoBlob = null;
  updatePublishButton();
  updateCharCounter();
}

function updatePublishButton() {
  const captionInput = document.getElementById('caption-input');
  const btn = document.getElementById('publish-btn');
  if (!captionInput || !btn) return;
  const caption = captionInput.value.trim();
  btn.disabled = !(selectedPhotoBlob && caption.length > 0 && caption.length <= MAX_CAPTION_LENGTH);
}

async function pickPhoto() {
  try {
    if (typeof tg.openFilePicker === 'function') {
      const files = await tg.openFilePicker({
        allowMultiple: false,
        accept: ['image/jpeg', 'image/png'],
      });

      if (!files || files.length === 0) return;

      const selectedFile = files[0];
      selectedPhotoBlob = await selectedFile.getBlob();
      showPreview(selectedPhotoBlob);
      updatePublishButton();
      return;
    }

    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/jpeg,image/png';
    input.style.display = 'none';

    input.onchange = (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      selectedPhotoBlob = file;
      showPreview(file);
      updatePublishButton();
      input.remove();
    };

    document.body.appendChild(input);
    input.click();
  } catch (e) {
    console.error('pickPhoto failed:', e);
    tg.showAlert('Не удалось выбрать фото');
  }
}

function showPreview(blob) {
  const url = URL.createObjectURL(blob);
  const preview = document.getElementById('photo-preview');
  if (preview) {
    preview.innerHTML = `<img src="${url}" alt="Превью">`;
    preview.classList.remove('hidden');
  }
}

async function publishPost() {
  const captionInput = document.getElementById('caption-input');
  if (!captionInput) return;
  const caption = captionInput.value.trim();
  if (!selectedPhotoBlob || !caption) return;

  if (caption.length > MAX_CAPTION_LENGTH) {
    tg.showAlert(`Подпись слишком длинная (макс. ${MAX_CAPTION_LENGTH} символов)`);
    return;
  }

  const btn = document.getElementById('publish-btn');
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = 'Публикация...';

  try {
    const formData = new FormData();
    formData.append('photo', selectedPhotoBlob, 'photo.jpg');

    const uploadRes = await fetch(`${API_BASE}/api/upload`, {
      method: 'POST',
      headers: authHeaders(),
      body: formData,
    });

    if (!uploadRes.ok) {
      const err = await uploadRes.json().catch(() => ({}));
      throw new Error(err.error || 'Ошибка загрузки фото');
    }
    const { photo_url } = await uploadRes.json();

    const postRes = await fetch(`${API_BASE}/api/posts`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ photo_url, caption }),
    });

    if (!postRes.ok) {
      const err = await postRes.json().catch(() => ({}));
      throw new Error(err.error || 'Ошибка создания поста');
    }

    closeModal();
    await loadPosts();
    tg.showAlert('Афиша опубликована');
  } catch (e) {
    console.error('publishPost failed:', e);
    tg.showAlert(e.message || 'Ошибка публикации');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Опубликовать';
  }
}