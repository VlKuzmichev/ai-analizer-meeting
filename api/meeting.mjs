import {randomUUID, timingSafeEqual} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {del, get, head} from '@vercel/blob';
import {handleUpload} from '@vercel/blob/client';
import {waitUntil} from '@vercel/functions';
import {analyzeVideo, configurationError, price} from '../server/analyze-video.mjs';
import {changeState, currentState, readResult, updateJob, writeResult} from '../server/meeting-store.mjs';
import {downloadCloud, MAX_VIDEO_BYTES, parseCloudUrl, UserError, videoName, writeVideo} from '../server/video-download.mjs';

const uploaded = /^meeting-analyzer\/uploads\/[\da-f-]{36}\.(mp4|webm)$/;
const taskId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const messages = {cache: {'Cache-Control': 'private, no-store'}};
const processing = 'Обрабатывается';

function json(body, status = 200) {
  return Response.json(body, {status, headers: messages.cache});
}

function authorized(request) {
  const token = process.env.APP_ACCESS_TOKEN || '';
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) return null;
  const a = Buffer.from(request.headers.get('authorization') || '');
  const b = Buffer.from('Bearer ' + token);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function bodyOf(request) {
  try {
    const body = await request.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* Invalid JSON is a client error. */ }
  throw new UserError('Неверные данные запроса');
}

async function runJob(id, source, confirmedHash, deadline) {
  const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
  let dir;
  let outcome;
  try {
    dir = await mkdtemp(join(tmpdir(), 'meeting-'));
    const path = join(dir, 'video');
    const update = fields => updateJob(id, fields);
    let digest;
    if (source.url) {
      digest = await downloadCloud(source.url, path, name => update({name}), signal);
    } else {
      const file = await get(source.pathname, {access: 'private', useCache: false, abortSignal: signal});
      if (!file?.stream) throw new UserError('Загруженное видео не найдено');
      digest = await writeVideo(file.stream, path, signal, file.blob.size);
    }
    const {meetings} = await currentState();
    const done = meetings.find(row => row.sha256 === digest && row.status === 'Готово' && row.has_result);
    if (done) {
      outcome = {status: 'Готово', duplicate: done.id};
    } else if (confirmedHash !== digest && meetings.some(row => row.sha256 === digest && row.status === 'Ошибка')) {
      outcome = {status: 'Ошибка', retry_sha256: digest, error: 'Нужно подтвердить повторную обработку'};
    } else {
      const result = await analyzeVideo(path, join(dir, 'audio.m4a'), async fields => {
        await update(fields.stage === 'Распознавание речи' ? {...fields, sha256: digest} : fields);
      }, signal);
      await writeResult(id, result);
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
      await updateJob(id, outcome, true);
    } catch {
      console.error('Could not save terminal meeting state', id);
    }
  }
}

async function start(body, source, started) {
  const id = randomUUID();
  const row = {
    id, created_at: new Date().toISOString(), name: source.name, source: source.url ? 'cloud' : 'local',
    status: processing, stage: 'Получение файла', error: null,
    cost: {transcription: price(null), summary: price(null)},
  };
  const accepted = await changeState(state => {
    if (!state.consent) throw new UserError('Сначала подтвердите согласие');
    if (state.active) return null;
    const previous = state.meetings.find(meeting => meeting.id === body.retry_id);
    state.active = {id, expiresAt: started + 310_000};
    state.meetings.unshift(row);
    return {confirmedHash: previous?.retry_sha256};
  });
  if (!accepted) return json({error: 'Уже обрабатывается другая встреча'}, 409);
  waitUntil(runJob(id, source, accepted.confirmedHash, started + 260_000));
  return json({id}, 202);
}

async function authorizeUpload(request) {
  const payload = await bodyOf(request);
  if (payload.type !== 'blob.upload-completed' && !authorized(request)) {
    return json({error: 'Требуется токен доступа'}, 401);
  }
  const options = await handleUpload({
    body: payload,
    request,
    onBeforeGenerateToken: async path => {
      if (!uploaded.test(path)) throw new UserError('Недопустимый путь загрузки');
      const issue = configurationError();
      if (issue) throw new UserError(issue);
      const state = await currentState();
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
      if (route === 'upload-token' && method === 'POST') return await authorizeUpload(request);
      const access = authorized(request);
      if (access === null) return json({error: 'На сервере не настроен APP_ACCESS_TOKEN'}, 503);
      if (!access) return json({error: 'Требуется токен доступа'}, 401);
      if (route === 'state' && method === 'GET') {
        const {meetings} = await currentState();
        const resolution = meetings.find(row => row.duplicate);
        return json({
          meetings: meetings.filter(row => !row.duplicate),
          config_error: configurationError(),
          cloud_resolution: resolution ? {id: resolution.id, duplicate: resolution.duplicate} : null,
        });
      }
      if (route === 'result' && method === 'GET') {
        const id = url.searchParams.get('id');
        if (!id || !taskId.test(id)) return json({error: 'Встреча не найдена'}, 404);
        const row = (await currentState()).meetings.find(meeting => meeting.id === id && meeting.has_result);
        const result = row && await readResult(id);
        return result ? json(result) : json({error: 'Результаты не найдены'}, 404);
      }
      if (route === 'consent' && method === 'GET') return json({consent: (await currentState()).consent});
      if (route === 'consent' && method === 'POST') {
        await changeState(state => { state.consent = true; });
        return json({ok: true});
      }
      if (method === 'POST' && ['cloud', 'upload'].includes(route)) {
        const issue = configurationError();
        if (issue) return json({error: issue}, 503);
        const body = await bodyOf(request);
        if (route === 'cloud') {
          const cloud = parseCloudUrl(body.url).href;
          return await start(body, {url: cloud, name: 'Видеозапись из облака'}, started);
        }
        const pathname = body.pathname;
        if (typeof pathname !== 'string' || !uploaded.test(pathname)) throw new UserError('Сначала загрузите видео');
        const metadata = await head(pathname);
        if (!metadata.size || metadata.size > MAX_VIDEO_BYTES) throw new UserError('Файл пустой или превышает 100 МБ');
        return await start(body, {pathname, name: videoName(body.name, 'Видеозапись')}, started);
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
