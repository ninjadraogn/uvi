// Microsoft Visual C++ v14 Redistributable 14.52.37025. Ссылка aka.ms меняется
// при обновлении пакета, поэтому закрепляем ответ CDN вместе с SHA-256.
const { createHash, randomUUID } = require('node:crypto');
const { readFile, rename, unlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');

const name = 'VC_redist.x64.exe';
const file = join(__dirname, name);
const size = 18_863_152;
const sha256 = '7aca0477c32519e54d888102ecf02495c8c05f83d61858a73bf75958ddc29835';
const url = 'https://download.visualstudio.microsoft.com/download/pr/' +
  `c5d455ba-0384-409f-a5c4-c8faba4b0205/${sha256.toUpperCase()}/${name}`;

function valid(data) {
  return data.length === size && createHash('sha256').update(data).digest('hex') === sha256;
}

// Кэш находится в buildResources. NSIS встраивает EXE один раз, вне app.asar.
module.exports = async function ensureVcRedist() {
  try {
    if (valid(await readFile(file))) return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  console.log(`[windows] Downloading ${name} from Microsoft`);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Cannot download ${name} (HTTP ${response.status})`);
  const data = Buffer.from(await response.arrayBuffer());
  if (!valid(data)) throw new Error(`Size or SHA-256 mismatch for ${name}`);

  const temp = `${file}.${randomUUID()}.part`;
  try {
    await writeFile(temp, data, { flag: 'wx' });
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
};
