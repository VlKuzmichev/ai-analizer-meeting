import {lookup} from 'node:dns/promises';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createHash} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import disposition from 'content-disposition';
import ipaddr from 'ipaddr.js';

export const MAX_VIDEO_BYTES = 100_000_000;
export class UserError extends Error {}

export function parseCloudUrl(input) {
  let url;
  try {
    if (typeof input !== 'string' || input.length > 8192 || /[\s\\]/u.test(input)) throw new Error();
    url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) throw new Error();
  } catch {
    throw new UserError('Укажите публичную ссылку HTTP или HTTPS на видео');
  }
  if (url.hostname === 'drive.google.com') {
    const match = url.pathname.match(/^\/file\/d\/([\w-]+)\/view\/?$/);
    if (match) {
      const download = new URL('https://drive.usercontent.google.com/download');
      download.searchParams.set('id', match[1]);
      download.searchParams.set('export', 'download');
      download.searchParams.set('confirm', 't');
      if (url.searchParams.has('resourcekey')) {
        download.searchParams.set('resourcekey', url.searchParams.get('resourcekey'));
      }
      return download;
    }
  }
  return url;
}

function safeName(name) {
  return name?.split(/[/\\]/).pop().replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, 220);
}

export function videoName(name, fallback) {
  return safeName(typeof name === 'string' ? name : '') || fallback;
}

function cloudName(headers, url) {
  try {
    const header = headers['content-disposition'];
    const filename = header && disposition.parse(header).parameters.filename;
    if (filename) {
      let name = filename;
      if (!/filename\*\s*=/i.test(header) && [...name].every(char => char.charCodeAt(0) <= 255)) {
        try {
          name = new TextDecoder('utf-8', {fatal: true}).decode(Buffer.from(name, 'latin1'));
        } catch { /* A literal Latin-1 filename is valid too. */ }
      }
      if (safeName(name)) return safeName(name);
    }
  } catch { /* Fall back to the final URL. */ }
  try {
    return videoName(decodeURIComponent(url.pathname.split('/').pop()), 'Видеозапись из облака');
  } catch {
    return 'Видеозапись из облака';
  }
}

async function publicResponse(url, signal) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = await lookup(hostname, {all: true});
  if (!addresses.length || addresses.some(entry => ipaddr.process(entry.address).range() !== 'unicast')) {
    throw new UserError('Ссылка должна вести на публичный сервер');
  }
  const peer = addresses.find(entry => entry.family === 4) || addresses[0];
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const request = send(url, {
      signal, agent: false, autoSelectFamily: false,
      lookup: (_host, _options, callback) => callback(null, peer.address, peer.family),
      headers: {'Accept-Encoding': 'identity'},
    }, resolve);
    request.setTimeout(15000, () => request.destroy(new Error('Download socket timeout')));
    request.on('error', reject);
    request.end();
  });
}

export async function writeVideo(stream, path, signal, expected) {
  let size = 0;
  const digest = createHash('sha256');
  const validate = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > MAX_VIDEO_BYTES) return callback(new UserError('Файл превышает 100 МБ'));
      digest.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(stream, validate, createWriteStream(path), {signal});
  if (!size) throw new UserError('Файл пустой');
  if (expected !== undefined && expected !== size) throw new UserError('Файл скачан не полностью');
  return digest.digest('hex');
}

export async function downloadCloud(input, path, onName, signal) {
  let url = parseCloudUrl(input);
  try {
    for (let hop = 0; hop <= 5; hop++) {
      const response = await publicResponse(url, signal);
      const {statusCode: status, headers} = response;
      if ([301, 302, 303, 307, 308].includes(status) && headers.location) {
        response.destroy();
        url = parseCloudUrl(new URL(headers.location, url).href);
        continue;
      }
      if (status !== 200) {
        response.destroy();
        throw new UserError('Файл недоступен для скачивания (HTTP ' + status + ')');
      }
      const type = (headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const length = headers['content-length'] === undefined ? undefined : Number(headers['content-length']);
      try {
        if (type.startsWith('text/') || ['application/xhtml+xml', 'application/json'].includes(type)) {
          throw new UserError('Ссылка открывает страницу. Проверьте доступ к файлу или укажите прямую ссылку на скачивание');
        }
        if (length !== undefined && (!Number.isSafeInteger(length) || length < 0)) {
          throw new UserError('Сервер сообщил неверный размер файла');
        }
        if (length > MAX_VIDEO_BYTES) throw new UserError('Файл превышает 100 МБ');
        await onName(cloudName(headers, url));
        return await writeVideo(response, path, signal, length);
      } finally {
        response.destroy();
      }
    }
    throw new UserError('Слишком много перенаправлений по ссылке');
  } catch (error) {
    if (error instanceof UserError) throw error;
    if (signal.aborted) throw new UserError('Истекло время скачивания файла');
    throw new UserError('Не удалось скачать видео по ссылке');
  }
}
