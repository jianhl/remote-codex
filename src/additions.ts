import { open, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { readProjectImage } from './images';
import { validPath, type Attachment, type CatalogItem, type FileRef, type Query } from './protocol';
import type { Rpc } from './rpc';

type Files = Extract<Query, { type: 'files' }>;
type Catalog = Extract<Query, { type: 'plugins' | 'apps' }>;
interface Plugin {
  id: string; name: string; enabled: boolean; installed: boolean; availability?: string;
  localVersion?: string | null;
  interface?: { displayName?: string; shortDescription?: string } | null;
}
interface App {
  id: string; name: string; description?: string; isEnabled: boolean; isAccessible: boolean;
}
interface InstalledApp {
  id: string; runtimeName: string | null; enabled: boolean; callable: boolean;
}
type Input = { type: 'text'; text: string; text_elements: [] } | { type: 'image'; url: string }
  | { type: 'mention'; name: string; path: string };

/** 路径来自常驻服务所在的机器。二次校验真实路径，避免通过链接或已被替换的目录引用工程外的文件。 */
async function checked(root: string, ref: FileRef) {
  const rootFolder = ref.type === 'folder' && ref.path === '';
  if (!rootFolder && !validPath(ref.path)) throw new Error('请输入工程内的相对路径。');
  const path = await realpath(resolve(root, ref.path));
  const name = relative(root, path);
  if (rootFolder ? path !== root : !name || isAbsolute(name) || name === '..' || name.startsWith('..' + sep))
    throw new Error('只能添加工程内的文件和文件夹。');
  const info = await stat(path);
  if (ref.type === 'folder' ? !info.isDirectory() : !info.isFile()) throw new Error('文件或文件夹已变更，请重新选择。');
  return path;
}

/** 插件的输入框图标来自执行端已安装的版本，不随 VSIX 分发。
 *  只解析缓存包自己的清单和小型静态 SVG，允许无图标的私有插件正常显示。
 */
async function composerIcon(plugin: Plugin) {
  const [name, market, extra] = plugin.id.split('@');
  const version = plugin.localVersion;
  if (!version || extra || ![market, name, version].every(x => x && /^[\w-][\w.-]*$/.test(x))) return;
  const root = await realpath(resolve(process.env.CODEX_HOME || resolve(homedir(), '.codex'), 'plugins/cache'));
  const folder = await checked(root, { type: 'folder', path: [market, name, version].join('/') });
  async function small(path: string) {
    const file = await open(await checked(folder, { type: 'file', path }), 'r');
    try {
      const bytes = Buffer.alloc(32769);
      const { bytesRead } = await file.read(bytes, 0, bytes.length);
      return bytesRead < bytes.length ? bytes.toString('utf8', 0, bytesRead) : '';
    } finally { await file.close(); }
  }
  const manifest = JSON.parse(await small('.codex-plugin/plugin.json'));
  const path = manifest.interface?.composerIcon;
  if (manifest.name !== name || typeof path !== 'string' || !path.endsWith('.svg')) return;
  const svg = (await small(path.replace(/^\.\//, ''))).replace(/<!--[^]*?-->/g, '').trim();
  if (!/^<svg\b/i.test(svg) || !/<\/svg>$/i.test(svg)
    || /<!|<\?|\bon\w+\s*=|href\s*=|url\s*\(|<(?!\/?(?:svg|g|path|rect|circle|ellipse|polygon|line|polyline|title)\b)/i.test(svg)) return;
  return svg;
}

export async function files(rpc: Rpc, cwd: string, q: Files, roots = [cwd]) {
  const multiple = roots.length > 1;
  const root = q.root ?? (roots.includes(cwd) ? cwd : roots[0]);
  if (!roots.includes(root)) throw new Error('只能查找当前工作区内的文件。');
  if (multiple && !q.root && !q.directory && !q.search) {
    const items = roots.map(root => ({ type: 'folder' as const, path: '', root, name: basename(root) || root }));
    return { type: 'files' as const, items, more: false };
  }
  const folder = await checked(root, { type: 'folder', path: q.directory });
  const prefix = q.directory ? q.directory + '/' : '';
  const items: FileRef[] = [];
  if (q.search) {
    // 由 Codex 自己进行模糊匹配。每个查询都固定根目录，不能通过输入框指定额外的搜索位置。
    const searchRoots = multiple && !q.root && !q.directory ? roots : [folder];
    const result = await rpc.request<{ files: { path: string; root?: string; match_type: string }[] }>('fuzzyFileSearch',
      { roots: searchRoots, query: q.search.trim(), cancellationToken: null }, 10000);
    for (const file of result.files) {
      const path = prefix + file.path.split(sep).join('/');
      const matched = searchRoots.length === 1 ? root : file.root;
      if (matched && roots.includes(matched) && validPath(path))
        items.push({ path, type: file.match_type === 'directory' ? 'folder' : 'file', ...(multiple && { root: matched }) });
    }
  } else {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.name === '.git' || !entry.isDirectory() && !entry.isFile()) continue;
      const path = prefix + entry.name;
      if (validPath(path)) items.push({ type: entry.isDirectory() ? 'folder' : 'file', path, ...(multiple && { root }) });
    }
    items.sort((a, b) => a.type === b.type ? a.path.localeCompare(b.path) : a.type === 'folder' ? -1 : 1);
  }
  return { type: 'files' as const, items: items.slice(0, 200), more: items.length > 200 };
}

/** 仅缓存可用的工具标识和展示文字。按线程区分应用权限，不下载远程图标，也不向页面发送凭证或插件路径。 */
export class Additions {
  private readonly catalogs = new Map<string, { items: CatalogItem[]; until: number }>();
  private readonly loading = new Map<string, Promise<CatalogItem[]>>();
  constructor(private rpc: Rpc, private cwd: string, private roots = [cwd]) {}

  private async installedApps(threadId: string | null): Promise<CatalogItem[] | undefined> {
    // 内置应用也在运行时快照中。普通 app/list 是商店目录，可能遗漏 Automations 等已授权工具。
    const snapshot = await this.rpc.request<{ apps: InstalledApp[] }>('app/installed', { threadId }, 15000)
      .catch(error => {
        if (error?.code !== -32601) throw error;
        return undefined;
      });
    if (!snapshot) return;
    const items: CatalogItem[] = [];
    const enabled = snapshot.apps.filter(x => x.enabled && x.callable);
    for (let i = 0; i < enabled.length; i += 100) {
      const chunk = enabled.slice(i, i + 100);
      // app/read 每次最多 100 个。网络暂时不可用时仍可按本地快照的运行时名称选择。
      const metadata = await this.rpc.request<{ apps: Pick<App, 'id' | 'name' | 'description'>[] }>(
        'app/read', { threadId, appIds: chunk.map(x => x.id) }, 8000).catch(() => undefined);
      for (const app of chunk) {
        const info = metadata?.apps.find(x => x.id === app.id);
        items.push({ type: 'app', id: app.id, name: info?.name || app.runtimeName || app.id,
          description: info?.description || '' });
      }
    }
    return items;
  }

  private async read({ type, threadId }: Catalog) {
    const items: CatalogItem[] = [];
    if (type === 'plugins') {
      const result = await this.rpc.request<{ marketplaces: { plugins: Plugin[] }[] }>(
        'plugin/installed', { cwds: this.roots }, 15000);
      let iconBudget = 512 * 1024;
      for (const market of result.marketplaces) for (const p of market.plugins) {
        if (!p.enabled || !p.installed || p.availability === 'DISABLED_BY_ADMIN') continue;
        const icon = iconBudget > 0 ? await composerIcon(p).catch(() => undefined) : undefined;
        if (icon) iconBudget -= icon.length;
        items.push({ type: 'plugin', id: p.id, name: p.interface?.displayName || p.name,
          description: p.interface?.shortDescription || '', ...(icon && { icon }) });
      }
    } else {
      const installed = await this.installedApps(threadId);
      if (installed) items.push(...installed);
      else {
        // 只为不支持 app/installed 的旧版 CLI 读取目录。禁用或受限的应用不展示。
        let cursor: string | null = null;
        const seen = new Set<string>();
        do {
          const result: { data: App[]; nextCursor?: string | null } = await this.rpc.request('app/list',
            { threadId, cursor, limit: 10000 }, 45000);
          for (const app of result.data) if (app.isEnabled && app.isAccessible)
            items.push({ type: 'app', id: app.id, name: app.name, description: app.description || '' });
          cursor = result.nextCursor || null;
          if (cursor && seen.has(cursor)) throw new Error('应用列表分页异常，请重试。');
          if (cursor) seen.add(cursor);
        } while (cursor);
      }
    }
    const unique = new Map<string, CatalogItem>();
    for (const item of items) {
      if (!/^[\w.@-]{1,256}$/.test(item.id) || !item.name) continue;
      unique.set(item.id, { ...item, name: item.name.replace(/[\r\n]/g, ' ').slice(0, 160),
        description: item.description.slice(0, 512) });
    }
    return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async catalog(query: Catalog) {
    const key = query.type === 'plugins' ? 'plugins' : 'apps/' + (query.threadId ?? '');
    const cached = this.catalogs.get(key);
    if (cached && cached.until > Date.now()) return { type: query.type, items: cached.items };
    let reading = this.loading.get(key);
    if (!reading) {
      reading = this.read(query).then(items => {
        if (this.catalogs.size >= 24) this.catalogs.delete(this.catalogs.keys().next().value!);
        this.catalogs.set(key, { items, until: Date.now() + 60000 });
        return items;
      }).finally(() => this.loading.delete(key));
      this.loading.set(key, reading);
    }
    return { type: query.type, items: await reading };
  }

  /** 首轮与运行中追加完全共用这条路径。历史只需要文字标签，图像字节不进入视图快照。 */
  async input(threadId: string | null, prompt: string, attachments: Attachment[] = [], disabled: string[] = [], cwd = this.cwd) {
    const extra: Input[] = [];
    const labels: string[] = [];
    let imageBytes = 0;
    for (const a of attachments) {
      if (a.type === 'sketch') {
        // 画板固定导出 960 × 540 PNG，不能通过附件传递远程图片链接或任意文件类型。
        const header = Buffer.from(a.url.slice(22, 62), 'base64');
        if (header.length < 24 || header.toString('ascii', 12, 16) !== 'IHDR'
          || header.readUInt32BE(16) !== 960 || header.readUInt32BE(20) !== 540) throw new Error('草图格式无效。');
        extra.push({ type: 'image', url: a.url });
        imageBytes += a.url.length;
        labels.push('〔草图〕');
      } else if (a.type === 'file' || a.type === 'folder') {
        const root = a.root ?? cwd;
        if (!this.roots.includes(root)) throw new Error('只能添加当前工作区内的文件。');
        const file = await checked(root, a);
        // 其他根目录使用实际执行路径。栅格图另外传递受检的字节。
        labels.push((a.type === 'folder' ? '文件夹 ' : '文件 ') + JSON.stringify(root === cwd && a.path ? a.path : file));
        if (a.type === 'file' && /^\.(png|jpe?g|webp|gif)$/i.test(extname(a.path))) {
          const img = await readProjectImage(root, a.path.split('/').map(encodeURIComponent).join('/'));
          imageBytes += img.base64.length;
          extra.push({ type: 'image', url: 'data:' + img.mime + ';base64,' + img.base64 });
        }
      } else if (a.type === 'app' || a.type === 'plugin') {
        // 发送路径始终由服务端目录构造。不可把任意用户文本当作真实的应用或插件授权。
        const key = a.type === 'plugin' ? 'plugins' : 'apps/' + (threadId ?? '');
        const item = this.catalogs.get(key)?.items.find(x => x.id === a.id);
        if (!item || a.type === 'plugin' && disabled.includes(a.id))
          throw new Error('此会话无法使用所选工具，请重新打开添加菜单后选择。');
        const path = a.type + '://' + item.id;
        const name = item.name.replace(/[\[\]]/g, '');
        labels.push('[' + (a.type === 'plugin' ? '@' : '$') + name + '](' + path + ')');
        extra.push({ type: 'mention', name, path });
      }
      if (imageBytes > 12 * 1024 * 1024) throw new Error('本次图片合计过大，请分开发送。');
    }
    const text = [prompt.trim(), labels.join('\n')].filter(Boolean).join('\n\n');
    if (text.length > 32000) throw new Error('消息和附件引用合计请控制在 32000 字符以内。');
    const input: Input[] = [{ type: 'text', text, text_elements: [] }, ...extra];
    return { text, input };
  }
}
