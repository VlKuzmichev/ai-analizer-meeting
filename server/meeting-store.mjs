import {BlobPreconditionFailedError, get, put} from '@vercel/blob';
import {UserError} from './video-download.mjs';

const indexPath = 'meeting-analyzer/state.json';
const storageOptions = {access: 'private'};
const writeOptions = {...storageOptions, contentType: 'application/json', addRandomSuffix: false};

export async function readJson(path) {
  const blob = await get(path, {...storageOptions, useCache: false});
  if (!blob) return null;
  if (blob.statusCode !== 200 || !blob.stream) throw new Error('Storage returned an invalid response');
  return {value: await new Response(blob.stream).json(), etag: blob.blob.etag};
}

export async function writeResult(id, value) {
  await put('meeting-analyzer/results/' + id + '.json', JSON.stringify(value), writeOptions);
}

export async function readResult(id) {
  return (await readJson('meeting-analyzer/results/' + id + '.json'))?.value;
}

export async function stateSnapshot() {
  const saved = await readJson(indexPath);
  return saved || {value: {consent: false, active: null, meetings: []}, etag: null};
}

function expire(state) {
  if (!state.active || state.active.expiresAt > Date.now()) return false;
  const row = state.meetings.find(meeting => meeting.id === state.active.id);
  if (row) Object.assign(row, {status: 'Ошибка', error: 'Обработка прервана по лимиту времени Vercel'});
  state.active = null;
  return true;
}

export async function changeState(edit) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const {value, etag} = await stateSnapshot();
    expire(value);
    const result = edit(value);
    try {
      await put(indexPath, JSON.stringify(value), {
        ...writeOptions,
        allowOverwrite: Boolean(etag),
        ...(etag ? {ifMatch: etag} : {}),
      });
      return result;
    } catch (error) {
      // The first conditional creation races on a missing object rather than an ETag.
      if (!(error instanceof BlobPreconditionFailedError) && (etag || !(await readJson(indexPath)))) throw error;
    }
  }
  throw new UserError('История обновляется другим запросом. Попробуйте ещё раз');
}

export async function currentState() {
  const {value} = await stateSnapshot();
  if (expire(value)) {
    await changeState(() => {});
    return (await stateSnapshot()).value;
  }
  return value;
}

export function updateJob(id, fields, terminal = false) {
  return changeState(state => {
    if (state.active?.id !== id) throw new Error('Task is no longer active');
    Object.assign(state.meetings.find(row => row.id === id), fields);
    if (terminal) state.active = null;
  });
}
