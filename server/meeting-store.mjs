import {BlobPreconditionFailedError, get, put} from '@vercel/blob';
import {UserError} from './video-download.mjs';

const storageOptions = {access: 'private'};
const writeOptions = {...storageOptions, contentType: 'application/json', addRandomSuffix: false};

async function readJson(path) {
  const blob = await get(path, {...storageOptions, useCache: false});
  if (!blob) return null;
  if (blob.statusCode !== 200 || !blob.stream) throw new Error('Storage returned an invalid response');
  return {value: await new Response(blob.stream).json(), etag: blob.blob.etag};
}

function expire(state) {
  if (!state.active || state.active.expiresAt > Date.now()) return false;
  const row = state.meetings.find(meeting => meeting.id === state.active.id);
  if (row) Object.assign(row, {status: 'Ошибка', error: 'Обработка прервана по лимиту времени Vercel'});
  state.active = null;
  return true;
}

export function meetingStore(workspace) {
  const prefix = 'meeting-analyzer/workspaces/' + workspace;
  const indexPath = prefix + '/state.json';
  const resultPath = id => prefix + '/results/' + id + '.json';

  async function snapshot() {
    return await readJson(indexPath) || {value: {consent: false, active: null, meetings: []}, etag: null};
  }

  async function changeState(edit) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const {value, etag} = await snapshot();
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
        // On first use, a competing request can create the previously absent index.
        if (!(error instanceof BlobPreconditionFailedError) && (etag || !(await readJson(indexPath)))) throw error;
      }
    }
    throw new UserError('История обновляется другим запросом. Попробуйте ещё раз');
  }

  async function currentState() {
    const {value} = await snapshot();
    if (!expire(value)) return value;
    await changeState(() => {});
    return (await snapshot()).value;
  }

  function updateJob(id, fields, terminal = false) {
    return changeState(state => {
      if (state.active?.id !== id) throw new Error('Task is no longer active');
      Object.assign(state.meetings.find(row => row.id === id), fields);
      if (terminal) state.active = null;
    });
  }

  return {
    changeState, currentState, updateJob,
    uploadPrefix: prefix + '/uploads/',
    async readResult(id) { return (await readJson(resultPath(id)))?.value; },
    async writeResult(id, value) { await put(resultPath(id), JSON.stringify(value), writeOptions); },
  };
}
