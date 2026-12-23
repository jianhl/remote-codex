export interface FileLink {
  path: string;
  location: string;
  line?: number;
  column?: number;
}

// Webview 与宿主使用同一套规则。Markdown 目标已经过 URL 编码，反引号中的路径则是原文。
export function parseFileLink(source: string, code = false): FileLink | undefined {
  if (!source || source.length > 8192) return;
  const uri = /^file:\/\/\//i.test(source);
  const position = /(?:#L?(\d+)(?:[C:](\d+))?(?:-L?\d+(?:C\d+)?)?|:(\d+)(?::(\d+))?)$/i.exec(source);
  const suffix = position?.[0] ?? '';
  let path = source.slice(uri ? 7 : 0, position?.index);
  // 冒号行号只用于有明显路径特征的目标，防止把 command:123 之类的协议当作文件。
  if (position?.[3] && !/[.\\/]/.test(path)) return;
  if (!code || uri) {
    try { path = decodeURIComponent(path.split(/[?#]/, 1)[0]); }
    catch { return; }
  }
  if (uri && /^\/[a-z]:[\\/]/i.test(path)) path = path.slice(1);
  const drive = /^[a-z]:[\\/]/i.test(path);
  // 拒绝 URI、网络共享、设备路径、备用数据流和会改变显示方向的控制字符。
  if (!path || path.trim() !== path || /^(?:\\|\/[\\/])|[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(path)
    || path.slice(drive ? 2 : 0).includes(':') || /[\\/]$/.test(path)) return;
  // 普通行内代码只识别带目录和扩展名的明确路径，避免把变量、命令或版本号变为链接。
  if (code && (!/^(?:\/|[^\s\\/]+[\\/])/.test(path) || !/\.[\w-]+$/.test(path) || /[<>"`|;&*]/.test(path))) return;
  const location = path + suffix;
  if (!position) return { path, location };
  const line = Number(position[1] ?? position[3]);
  const column = Number(position[2] ?? position[4] ?? 1);
  if (line < 1 || column < 1 || line > 0x7fffffff || column > 0x7fffffff) return;
  return { path, location, line, column };
}
