import {chmod, copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const root = new URL('../', import.meta.url);
const output = new URL('dist/', root);
const html = await readFile(new URL('static/index.html', root), 'utf8');
const marker = '<meta name="deployment" content="local">';
if (!html.includes(marker)) throw new Error('Missing deployment marker in index.html');

if (process.platform === 'linux') {
  await Promise.all([
    chmod(new URL('node_modules/ffmpeg-static/ffmpeg', root), 0o755),
    chmod(new URL('node_modules/ffprobe-static/bin/linux/' + process.arch + '/ffprobe', root), 0o755),
  ]);
}
await mkdir(new URL('static/', output), {recursive: true});
await Promise.all([
  writeFile(new URL('index.html', output), html.replace(marker, '<meta name="deployment" content="vercel">')),
  ...['app.js', 'style.css'].map(name =>
    copyFile(new URL('static/' + name, root), new URL('static/' + name, output))),
  build({
    stdin: {contents: 'export {upload} from "@vercel/blob/client";', resolveDir: fileURLToPath(root)},
    bundle: true,
    platform: 'browser',
    format: 'esm',
    minify: true,
    outfile: fileURLToPath(new URL('static/blob-client.js', output)),
  }),
]);
