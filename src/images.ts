import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Answer } from './protocol';

export type ImageReply = Extract<Answer, { type: 'image' }>;
const maximum = 8 * 1024 * 1024;
const denied = '只显示当前工程内的图片';

function inside(root: string, file: string) {
  const name = relative(root, file);
  return name && name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name);
}

/** 路径以执行端系统为准，永远不将 SSH 主机的文件路径换算为本地源码副本。
 * markdown-it 已将中文和反斜杠转成百分号编码。只解码一次，再检查绝对位置。
 */
function localPath(root: string, source: string) {
  if (!source || source.length > 8192) throw new Error(denied);
  const raw = source.split(/[?#]/, 1)[0];
  const file = /^file:\/\/\//i.test(raw) ? fileURLToPath(raw) : decodeURIComponent(raw);
  // 拒绝网络共享、设备路径、磁盘备用数据流和 URI。盘符只在 Windows 原生进程有效。
  const drive = process.platform === 'win32' && /^[a-z]:[\\/]/i.test(file);
  if (!file || /[\x00-\x1f]/.test(file) || /^[\\/]{2}/.test(file) || file.slice(drive ? 2 : 0).includes(':'))
    throw new Error(denied);
  const path = resolve(root, file);
  if (!inside(root, path)) throw new Error(denied);
  return path;
}

/** 不能根据后缀直接把任意文件当作图片回传。只接受能识别的栅格文件签名，排除 HTML 和 SVG。 */
function imageType(file: string, bytes: Buffer) {
  const ext = extname(file).toLowerCase();
  const tag = (start: number, length: number) => bytes.toString('latin1', start, start + length);
  if (ext === '.png' && tag(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (['.jpg', '.jpeg'].includes(ext) && tag(0, 3) === '\xff\xd8\xff') return 'image/jpeg';
  if (ext === '.gif' && ['GIF87a', 'GIF89a'].includes(tag(0, 6))) return 'image/gif';
  if (ext === '.webp' && tag(0, 4) === 'RIFF' && tag(8, 4) === 'WEBP') return 'image/webp';
  throw new Error('图片格式无效或不支持');
}

export async function readProjectImage(cwd: string, source: string): Promise<ImageReply> {
  const root = await realpath(cwd);
  const path = localPath(root, source);
  if (!/^\.(?:png|jpe?g|gif|webp)$/i.test(extname(path))) throw new Error('图片格式不支持');
  const file = await realpath(path);
  if (!inside(root, file)) throw new Error(denied);
  // 打开前排除目录、设备和管道。打开后再次验证文件身份，防止检查与读取之间换成其他文件。
  const info = await stat(file);
  if (!info.isFile()) throw new Error(denied);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw new Error(denied);
    if (process.platform === 'linux' && !inside(root, await realpath('/proc/self/fd/' + handle.fd))) throw new Error(denied);
    if (opened.size > maximum) throw new Error('图片超过 8 MiB');
    // 按已检查的大小分配，读取期间即使文件还在增长，也不会突破上限。
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('图片正在写入，请重试');
      offset += bytesRead;
    }
    return { type: 'image', mime: imageType(path, bytes), base64: bytes.toString('base64') };
  } finally { await handle.close(); }
}
