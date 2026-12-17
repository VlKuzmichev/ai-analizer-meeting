import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {del, get, head} from '@vercel/blob';
import {handleUpload} from '@vercel/blob/client';
import {waitUntil} from '@vercel/functions';
import {analyzeVideo, configurationError, price} from '../server/analyze-video.mjs';
import {meetingStore} from '../server/meeting-store.mjs';
import {downloadCloud, MAX_VIDEO_BYTES, parseCloudUrl, UserError, videoName, writeVideo} from '../server/video-download.mjs';

const uploadedName = /^[\da-f-]{36}\.(mp4|webm)$/;
const taskId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const processing = 'Обрабатывается';
const cookieName = '__Host-meeting-browser';

function json(body, status = 200, newSession = null) {
  const headers = {'Cache-Control': 'private, no-store'};
  if (newSession) {
    headers['Set-Cookie'] = cookieName + '=' + newSession + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=31536000';
  }
  return Response.json(body, {status, headers});
}

function browserSession(request) {
  const cookies = request.headers.get('cookie') || '';
  return cookies.match(/(?:^|;\s*)__Host-meeting-browser=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
}

function isOwnedUpload(path, store) {
  return typeof path === 'string' && path.startsWith(store.uploadPrefix)
    && uploadedName.test(path.slice(store.uploadPrefix.length));
}

async function bodyOf(request) {
  try {
    const body = await request.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* Invalid JSON is a client error. */ }
  throw new UserError('Неверные данные запроса');
}

async function runJob(store, id, source, confirmedHash, deadline) {
  const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
  let dir;
  let outcome;
  try {
    dir = await mkdtemp(join(tmpdir(), 'meeting-'));
    const path = join(dir, 'video');
    const update = fields => store.updateJob(id, fields);
    let digest;
    if (source.url) {
      digest = await downloadCloud(source.url, path, name => update({name}), signal);
    } else {
      const file = await get(source.pathname, {access: 'private', useCache: false, abortSignal: signal});
      if (!file?.stream) throw new UserError('Загруженное видео не найдено');
      digest = await writeVideo(file.stream, path, signal, file.blob.size);
    }
    const {meetings} = await store.currentState();
    const done = meetings.find(row => row.sha256 === digest && row.status === 'Готово' && row.has_result);
    if (done) {
      outcome = {status: 'Готово', duplicate: done.id};
    } else if (confirmedHash !== digest && meetings.some(row => row.sha256 === digest && row.status === 'Ошибка')) {
      outcome = {status: 'Ошибка', retry_sha256: digest, error: 'Нужно подтвердить повторную обработку'};
    } else {
      const result = await analyzeVideo(path, join(dir, 'audio.m4a'), async fields => {
        await update(fields.stage === 'Распознавание речи' ? {...fields, sha256: digest} : fields);
      }, signal);
      await store.writeResult(id, result);
      outcome = {status: 'Готово', has_result: true};
    }
  } catch (error) {
    outcome = {status: 'Ошибка', error: signal.aborted ? 'Истекло время обработки на Vercel'
      : error instanceof UserError ? error.message : 'Не удалось обработать запись'};
  } finally {
    try {
      // The upload also has a TTL in case Vercel stops the worker before cleanup.
      await Promise.all([dir && rm(dir, {recursive: true, force: true}), source.pathname && del(source.pathname)]);
    } catch {
      console.warn('Meeting cleanup did not complete', id);
    }
    try {
      await store.updateJob(id, outcome, true);
    } catch {
      console.error('Could not save terminal meeting state', id);
    }
  }
}

async function start(store, body, source, started) {
  const id = randomUUID();
  const row = {
    id, created_at: new Date().toISOString(), name: source.name, source: source.url ? 'cloud' : 'local',
    status: processing, stage: 'Получение файла', error: null,
    cost: {transcription: price(null), summary: price(null)},
  };
  const accepted = await store.changeState(state => {
    if (!state.consent) throw new UserError('Сначала подтвердите согласие');
    if (state.active) return null;
    const previous = state.meetings.find(meeting => meeting.id === body.retry_id);
    state.active = {id, expiresAt: started + 310_000};
    state.meetings.unshift(row);
    return {confirmedHash: previous?.retry_sha256};
  });
  if (!accepted) return json({error: 'Уже обрабатывается другая встреча'}, 409);
  waitUntil(runJob(store, id, source, accepted.confirmedHash, started + 260_000));
  return json({id}, 202);
}

async function authorizeUpload(store, request) {
  const payload = await bodyOf(request);
  const options = await handleUpload({
    body: payload,
    request,
    onBeforeGenerateToken: async path => {
      if (!isOwnedUpload(path, store)) throw new UserError('Недопустимый путь загрузки');
      const issue = configurationError();
      if (issue) throw new UserError(issue);
      const state = await store.currentState();
      if (!state.consent) throw new UserError('Сначала подтвердите согласие');
      if (state.active) throw new UserError('Уже обрабатывается другая встреча');
      return {
        allowedContentTypes: ['video/mp4', 'video/webm'], maximumSizeInBytes: MAX_VIDEO_BYTES,
        addRandomSuffix: false, validUntil: Date.now() + 15 * 60_000, ttlDays: 1,
      };
    },
  });
  return json(options);
}

export default {
  async fetch(request) {
    const started = Date.now();
    const url = new URL(request.url);
    const route = url.searchParams.get('route');
    const method = request.method;
    try {
      const origin = request.headers.get('origin');
      if (method === 'POST' && ((origin && origin !== url.origin) || request.headers.get('sec-fetch-site') === 'cross-site')) {
        return json({error: 'Запрос должен быть отправлен со страницы приложения'}, 403);
      }
      const existing = browserSession(request);
      const newSession = !existing && route === 'state' && method === 'GET'
        ? randomBytes(32).toString('base64url') : null;
      const session = existing || newSession;
      if (!session) return json({error: 'Обновите страницу приложения и разрешите cookie для истории встреч'}, 409);
      const workspace = createHash('sha256').update(session).digest('hex');
      const store = meetingStore(workspace);
      if (route === 'upload-token' && method === 'POST') return await authorizeUpload(store, request);
      if (route === 'state' && method === 'GET') {
        const {meetings, consent} = await store.currentState();
        const resolution = meetings.find(row => row.duplicate);
        return json({
          meetings: meetings.filter(row => !row.duplicate),
          consent,
          upload_prefix: store.uploadPrefix,
          config_error: configurationError(),
          cloud_resolution: resolution ? {id: resolution.id, duplicate: resolution.duplicate} : null,
        }, 200, newSession);
      }
      if (route === 'result' && method === 'GET') {
        const id = url.searchParams.get('id');
        if (!id || !taskId.test(id)) return json({error: 'Встреча не найдена'}, 404);
        const row = (await store.currentState()).meetings.find(meeting => meeting.id === id && meeting.has_result);
        const result = row && await store.readResult(id);
        return result ? json(result) : json({error: 'Результаты не найдены'}, 404);
      }
      if (route === 'consent' && method === 'POST') {
        await store.changeState(state => { state.consent = true; });
        return json({ok: true});
      }
      if (method === 'POST' && ['cloud', 'upload'].includes(route)) {
        const issue = configurationError();
        if (issue) return json({error: issue}, 503);
        const body = await bodyOf(request);
        if (route === 'cloud') {
          const cloud = parseCloudUrl(body.url).href;
          return await start(store, body, {url: cloud, name: 'Видеозапись из облака'}, started);
        }
        const pathname = body.pathname;
        if (!isOwnedUpload(pathname, store)) throw new UserError('Сначала загрузите видео');
        const metadata = await head(pathname);
        if (!metadata.size || metadata.size > MAX_VIDEO_BYTES) throw new UserError('Файл пустой или превышает 100 МБ');
        return await start(store, body, {pathname, name: videoName(body.name, 'Видеозапись')}, started);
      }
      return json({error: 'Маршрут не найден'}, 404);
    } catch (error) {
      if (error instanceof UserError) return json({error: error.message}, 400);
      if (error?.name === 'BlobNotFoundError') return json({error: 'Загруженное видео не найдено'}, 404);
      console.error('Meeting API failure', route, error?.name);
      return json({error: 'Ошибка сервера. Проверьте подключение приватного Vercel Blob'}, 503);
    }
  },
};
