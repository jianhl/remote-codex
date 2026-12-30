import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Answer } from './protocol';

export type ImageReply = Extract<Answer, { type: 'image' }>;
const maximum = 8 * 1024 * 1024;
export const outsideProjectImage = '图片不在当前工程内';
const denied = '图片路径无效或文件不可读取';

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
  return resolve(root, file);
}

/** 只接受能识别的栅格文件签名，排除 HTML 和 SVG。 */
export function imageType(bytes: Buffer) {
  const tag = (start: number, length: number) => bytes.toString('latin1', start, start + length);
  if (tag(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (tag(0, 3) === '\xff\xd8\xff') return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(tag(0, 6))) return 'image/gif';
  if (tag(0, 4) === 'RIFF' && tag(8, 4) === 'WEBP') return 'image/webp';
  throw new Error('图片格式无效或不支持');
}

export function inlineImage(value: string, declaredType?: string): ImageReply {
  const prefix = /^data:(image\/(?:png|jpeg|gif|webp));base64,/i.exec(value);
  const base64 = prefix ? value.slice(prefix[0].length) : value;
  if (base64.length > 4 * Math.ceil(maximum / 3)) throw new Error('图片超过 8 MiB');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 === 1)
    throw new Error('图片编码无效');
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > maximum) throw new Error('图片超过 8 MiB');
  const mime = imageType(bytes);
  const expected = declaredType ?? prefix?.[1];
  if (expected && expected.toLowerCase() !== mime) throw new Error('图片类型与内容不符');
  return { type: 'image', mime, base64: bytes.toString('base64') };
}

export async function readProjectImage(cwd: string, source: string, roots?: readonly string[]): Promise<ImageReply> {
  const base = roots ? cwd : await realpath(cwd);
  const path = localPath(base, source);
  const root = (roots ?? [base]).find(root => inside(root, path));
  if (!root) throw new Error(outsideProjectImage);
  return readRaster(path, file => !!inside(root, file));
}

/** 仅用于执行端已从会话条目核实的图片。授权精确到文件，不扩大工程的可读目录。 */
export async function readRecordedImage(cwd: string, source: string, roots: readonly string[]): Promise<ImageReply> {
  const path = localPath(cwd, source);
  const root = roots.find(root => inside(root, path));
  if (root) return readRaster(path, file => !!inside(root, file));
  const expected = join(await realpath(dirname(path)), basename(path));
  return readRaster(path, file => file === expected);
}

async function readRaster(path: string, allowed: (file: string) => boolean): Promise<ImageReply> {
  if (!/^\.(?:png|jpe?g|gif|webp)$/i.test(extname(path))) throw new Error('图片格式不支持');
  const file = await realpath(path);
  if (!allowed(file)) throw new Error('图片路径指向未授权的文件');
  // 打开前排除目录、设备和管道。打开后再次验证文件身份，防止检查与读取之间换成其他文件。
  const info = await stat(file);
  if (!info.isFile()) throw new Error(denied);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw new Error(denied);
    if (process.platform === 'linux' && !allowed(await realpath('/proc/self/fd/' + handle.fd))) throw new Error(denied);
    if (opened.size > maximum) throw new Error('图片超过 8 MiB');
    // 按已检查的大小分配，读取期间即使文件还在增长，也不会突破上限。
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('图片正在写入，请重试');
      offset += bytesRead;
    }
    const mime = imageType(bytes);
    const ext = extname(path).toLowerCase();
    if (mime !== 'image/' + (ext === '.jpg' ? 'jpeg' : ext.slice(1))) throw new Error('图片格式无效或不支持');
    return { type: 'image', mime, base64: bytes.toString('base64') };
  } finally { await handle.close(); }
}
