const $ = selector => document.querySelector(selector);
const file = $('#file');
const cloudUrl = $('#cloudUrl');
const drop = $('#drop');
const hosted = $('meta[name="deployment"]').content === 'vercel';
const tokenStorageKey = 'meeting-access';
let accessToken = hosted ? sessionStorage.getItem(tokenStorageKey) || '' : '';
let rows = [];
let selected = null;
let consent = false;
let loaded = false;
let config = null;
let submitting = false;
let refreshing = false;
let cloudAttempt = null;
let cloudInputError = '';
const meetingResults = new Map();
const pendingResults = new Set();

const isActive = row => row.status === 'Обрабатывается';
const hasActive = () => rows.some(isActive);
const stageLabel = row => isActive(row) ? row.stage || 'Получение файла' : row.status;
const cloudFailure = row => row?.source === 'cloud' && row.status === 'Ошибка'
  && row.stage === 'Получение файла' && !row.retry_sha256 ? row.error : '';

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('#theme').textContent = theme === 'dark' ? 'Светлая тема' : 'Тёмная тема';
  $('#theme').setAttribute('aria-pressed', String(theme === 'light'));
}
setTheme(localStorage.theme === 'light' ? 'light' : 'dark');
$('#theme').onclick = () => {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.theme = theme;
  setTheme(theme);
};

const usdFormat = new Intl.NumberFormat('ru-RU', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function money(value) {
  return value?.usd == null ? 'Стоимость неизвестна' : usdFormat.format(value.usd) + ' · ' + value.label;
}

function render() {
  const locked = hosted && !accessToken;
  $('#accessForm').classList.toggle('hidden', !locked);
  $('#dashboard').classList.toggle('hidden', locked);
  $('#signOut').classList.toggle('hidden', !hosted || locked);
  const active = rows.find(isActive);
  const disabled = !loaded || !consent || !!config || submitting || !!active;
  file.disabled = cloudUrl.disabled = $('#cloudAdd').disabled = disabled;
  $('#consent').classList.toggle('hidden', locked || !loaded || consent);
  $('#config').textContent = config || '';
  const activeStage = active ? stageLabel(active) + ' — ' + active.name : submitting ? 'Получение файла' : '';
  if ($('#activeStage').textContent !== activeStage) $('#activeStage').textContent = activeStage;
  $('#emptyHistory').classList.toggle('hidden', rows.length !== 0 || submitting);
  const list = $('#list');
  const historyScroll = list.scrollTop;
  list.tabIndex = rows.length ? 0 : -1;
  list.replaceChildren();
  for (const row of rows) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'item' + (selected === row.id ? ' active' : '');
    const details = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = row.name;
    const date = document.createElement('div');
    date.className = 'meta';
    date.textContent = new Date(row.created_at).toLocaleString('ru-RU');
    const status = document.createElement('span');
    status.className = 'status ' + (row.status === 'Готово' ? 'ready' : row.status === 'Ошибка' ? 'failed' : 'working');
    status.textContent = stageLabel(row);
    details.append(name, date);
    button.append(details, status);
    button.onclick = () => { selected = row.id; render(); };
    list.append(button);
  }
  list.scrollTop = historyScroll;

  const row = rows.find(item => item.id === selected);
  const cloudError = submitting ? '' : cloudInputError || cloudFailure(row);
  const cloudNotice = cloudError
    ? cloudError.replace(/[.\s]+$/, '') + '. Можно загрузить видео с диска через «Выбрать файл».'
    : '';
  if ($('#cloudError').textContent !== cloudNotice) $('#cloudError').textContent = cloudNotice;
  $('#result').classList.toggle('hidden', !row);
  if (!row) return;
  const status = $('#meetingStatus');
  status.className = row.error ? 'error' : '';
  status.textContent = row.error ? [row.stage, row.error].filter(Boolean).join(' — ') : isActive(row) ? stageLabel(row) : '';
  $('#resultContent').classList.toggle('hidden', row.status !== 'Готово');
  $('#resultCost').classList.toggle('hidden', isActive(row));
  const details = hosted && row.has_result ? meetingResults.get(row.id) : row;
  $('#summary').textContent = details?.summary || '';
  $('#transcript').textContent = details?.transcript || '';
  $('#copySummary').disabled = !details?.summary;
  $('#copyTranscript').disabled = !details?.transcript;
  if (hosted && row.has_result && !details) {
    status.textContent = 'Загрузка результатов';
    loadMeetingResult(row.id);
  }
  const a = row.cost?.transcription;
  const b = row.cost?.summary;
  const total = a?.usd != null && b?.usd != null
    ? usdFormat.format(a.usd + b.usd) + ' · расчётная стоимость'
    : 'Стоимость неполная или неизвестна';
  $('#cost').textContent = ['Распознавание: ' + money(a), 'Конспект: ' + money(b), 'Итого: ' + total].join('\n');
  $('#cost').style.whiteSpace = 'pre-line';
}

async function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers);
  if (hosted && accessToken) headers.set('Authorization', 'Bearer ' + accessToken);
  const endpoint = hosted ? '/api/meeting?route=' + path.slice('/api/'.length) : path;
  const response = await fetch(endpoint, {...options, headers, redirect: 'error'});
  if (hosted && response.status === 401) {
    sessionStorage.removeItem(tokenStorageKey);
    accessToken = '';
    rows = [];
    selected = null;
    cloudAttempt = null;
    cloudInputError = '';
    meetingResults.clear();
    consent = false;
    loaded = false;
    $('#accessError').textContent = 'Неверный токен доступа';
    render();
    throw new Error('Unauthorized');
  }
  return response;
}

async function loadMeetingResult(id) {
  if (pendingResults.has(id)) return;
  pendingResults.add(id);
  try {
    const response = await apiFetch('/api/result&id=' + encodeURIComponent(id), {cache: 'no-store'});
    if (!response.ok) throw new Error('Result unavailable');
    const result = await response.json();
    if (accessToken) meetingResults.set(id, result);
    if (selected === id) render();
  } catch {
    if (selected === id) $('#meetingStatus').textContent = 'Не удалось загрузить результаты';
  } finally {
    pendingResults.delete(id);
  }
}

async function refresh() {
  if (refreshing || (hosted && !accessToken)) return;
  refreshing = true;
  let retry = null;
  try {
    const [state, permission] = await Promise.all([
      apiFetch('/api/state', {cache: 'no-store'}).then(response => {
        return response.json().then(state => {
          if (!response.ok) throw new Error(state.error || 'Не удалось получить состояние задачи');
          return state;
        });
      }),
      apiFetch('/api/consent', {cache: 'no-store'}).then(response => {
        if (!response.ok) throw new Error('Consent unavailable');
        return response.json();
      }),
    ]);
    rows = state.meetings;
    config = state.config_error;
    consent = permission.consent;
    loaded = true;
    const resolution = state.cloud_resolution;
    if (resolution?.id === selected) selected = resolution.duplicate;
    if (!rows.some(row => row.id === selected)) selected = rows[0]?.id ?? null;

    if (cloudAttempt) {
      const row = rows.find(item => item.id === cloudAttempt.id);
      if (row && !isActive(row)) {
        if (row.retry_sha256) retry = cloudAttempt;
        if (row.id !== selected && cloudFailure(row)) cloudInputError = cloudFailure(row);
        cloudAttempt = null;
      } else if (resolution?.id === cloudAttempt.id) {
        cloudAttempt = null;
      }
    }
    render();
  } catch (error) {
    $('#message').textContent = typeof error.message === 'string' && /[А-Яа-яЁё]/.test(error.message)
      ? error.message : 'Не удалось связаться с сервером обработки';
  } finally {
    refreshing = false;
  }
  if (retry && confirm('Этот файл уже обрабатывался с ошибкой. Повторная попытка может вызвать новые расходы. Продолжить?')) {
    if (retry.video) await submitHostedVideo(retry.video, retry.id);
    else await submitCloud(retry.url, retry.id);
  }
}

async function submit(path, options) {
  submitting = true;
  $('#message').textContent = '';
  render();
  try {
    const response = await apiFetch(path, {method: 'POST', ...options});
    return await response.json();
  } catch {
    $('#message').textContent = 'Не удалось отправить запрос';
    return null;
  } finally {
    submitting = false;
  }
}

async function upload(video) {
  if (!video || file.disabled) return;
  cloudInputError = '';
  if (!/\.(mp4|webm)$/i.test(video.name) || video.size > 100000000 || !video.size) {
    $('#message').textContent = 'Выберите непустое видео MP4 или WebM размером до 100 МБ';
    file.value = '';
    return;
  }
  if (hosted) {
    await submitHostedVideo(video);
    file.value = '';
    return;
  }
  const body = new FormData();
  body.append('file', video);
  let result = await submit('/api/upload', {body});
  if (result?.confirm_retry && confirm('Этот файл уже обрабатывался с ошибкой. Повторная попытка может вызвать новые расходы. Продолжить?')) {
    body.append('retry', 'true');
    result = await submit('/api/upload', {body});
  }
  if (result?.error) $('#message').textContent = result.error;
  if (result?.id || result?.duplicate) selected = result.id || result.duplicate;
  file.value = '';
  render();
  await refresh();
}

async function submitHostedVideo(video, retryId = null) {
  submitting = true;
  $('#message').textContent = '';
  render();
  try {
    const {upload: uploadBlob} = await import('/static/blob-client.js');
    const extension = video.name.toLowerCase().endsWith('.webm') ? 'webm' : 'mp4';
    const pathname = 'meeting-analyzer/uploads/' + crypto.randomUUID() + '.' + extension;
    await uploadBlob(pathname, video, {
      access: 'private',
      contentType: 'video/' + extension,
      multipart: video.size > 5_000_000,
      handleUploadUrl: '/api/meeting?route=upload-token',
      headers: {Authorization: 'Bearer ' + accessToken},
    });
    const response = await apiFetch('/api/upload', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({pathname, name: video.name, retry_id: retryId}),
    });
    const result = await response.json();
    if (!response.ok) $('#message').textContent = result.error || 'Не удалось запустить обработку';
    else {
      selected = result.id;
      cloudAttempt = {id: result.id, video};
    }
  } catch {
    $('#message').textContent = 'Не удалось загрузить видео на сервер';
  } finally {
    submitting = false;
    render();
  }
  await refresh();
}

async function submitCloud(url, retryId = null) {
  if (cloudUrl.disabled) return;
  cloudInputError = '';
  if (!url || !cloudUrl.validity.valid) {
    cloudInputError = 'Укажите корректную ссылку на видеозапись';
    render();
    return;
  }
  const result = await submit('/api/cloud', {
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({url, retry_id: retryId}),
  });
  if (result?.error) cloudInputError = result.error;
  if (result?.id) {
    selected = result.id;
    cloudAttempt = {id: result.id, url};
  }
  render();
  await refresh();
}

$('#cloudForm').onsubmit = event => {
  event.preventDefault();
  submitCloud(cloudUrl.value.trim());
};
cloudUrl.oninput = () => {
  if (cloudInputError) {
    cloudInputError = '';
    render();
  }
};
$('#agree').onclick = async () => {
  try {
    const response = await apiFetch('/api/consent', {method: 'POST'});
    if (!response.ok) throw new Error();
    await refresh();
  } catch {
    $('#message').textContent = 'Не удалось сохранить согласие';
  }
};
file.onchange = () => upload(file.files[0]);
drop.ondragover = event => {
  event.preventDefault();
  if (!file.disabled) drop.classList.add('dragging');
};
drop.ondragleave = () => drop.classList.remove('dragging');
drop.ondrop = event => {
  event.preventDefault();
  drop.classList.remove('dragging');
  upload(event.dataTransfer.files[0]);
};
$('#copySummary').onclick = () => navigator.clipboard.writeText($('#summary').textContent);
$('#copyTranscript').onclick = () => navigator.clipboard.writeText($('#transcript').textContent);
window.addEventListener('beforeunload', event => {
  if (submitting || hasActive()) {
    event.preventDefault();
    event.returnValue = '';
  }
});
$('#accessForm').onsubmit = event => {
  event.preventDefault();
  const input = $('#accessToken');
  accessToken = input.value.trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(accessToken)) {
    accessToken = '';
    $('#accessError').textContent = 'Проверьте формат токена доступа';
    return;
  }
  input.value = '';
  $('#accessError').textContent = '';
  sessionStorage.setItem(tokenStorageKey, accessToken);
  render();
  refresh();
};
$('#signOut').onclick = () => {
  sessionStorage.removeItem(tokenStorageKey);
  location.reload();
};
render();
refresh();
setInterval(() => { if (!submitting && (hasActive() || cloudAttempt)) refresh(); }, 1500);
window.addEventListener('focus', () => { if (!submitting) refresh(); });
