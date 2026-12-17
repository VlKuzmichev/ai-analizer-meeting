import {BlobNotFoundError, BlobPreconditionFailedError, get, head, put} from '@vercel/blob';
import {UserError} from './video-download.mjs';

const storageOptions = {access: 'private'};
const writeOptions = {...storageOptions, contentType: 'application/json', addRandomSuffix: false};

async function readJson(path) {
  const blob = await get(path, {...storageOptions, useCache: false});
  if (!blob) return null;
  if (blob.statusCode !== 200 || !blob.stream) throw new Error('Storage returned an invalid response');
  return new Response(blob.stream).json();
}

class StateConflictError extends UserError {}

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
  const emptyState = () => ({consent: false, active: null, meetings: []});

  async function writableSnapshot() {
    try {
      // Use the storage metadata ETag for writes. The GET response may carry
      // a representation-specific HTTP ETag, for example after compression.
      const {etag} = await head(indexPath);
      if (!etag) throw new Error('Meeting index has no storage ETag');
      const value = await readJson(indexPath);
      if (!value) throw new BlobPreconditionFailedError();
      return {value, etag};
    } catch (error) {
      if (!(error instanceof BlobNotFoundError)) throw error;
      return {value: emptyState(), etag: null};
    }
  }

  async function changeState(edit) {
    for (let attempt = 0; attempt < 4; attempt++) {
      let etag;
      try {
        const snapshot = await writableSnapshot();
        etag = snapshot.etag;
        expire(snapshot.value);
        const result = edit(snapshot.value);
        await put(indexPath, JSON.stringify(snapshot.value), {
          ...writeOptions,
          allowOverwrite: Boolean(etag),
          ...(etag ? {ifMatch: etag} : {}),
        });
        return result;
      } catch (error) {
        // On first use, a competing request can create the previously absent index.
        if (!(error instanceof BlobPreconditionFailedError) && (etag !== null || error instanceof UserError || !(await readJson(indexPath)))) throw error;
      }
    }
    throw new StateConflictError('История обновляется другим запросом. Попробуйте ещё раз');
  }

  async function currentState() {
    const value = await readJson(indexPath) || emptyState();
    if (!expire(value)) return value;
    try {
      await changeState(() => {});
    } catch (error) {
      if (!(error instanceof StateConflictError)) throw error;
      // Keep history readable even if the terminal update cannot yet be saved.
      const latest = await readJson(indexPath) || value;
      expire(latest);
      return latest;
    }
    return await readJson(indexPath) || value;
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
    async readResult(id) { return readJson(resultPath(id)); },
    async writeResult(id, value) { await put(resultPath(id), JSON.stringify(value), writeOptions); },
  };
}
