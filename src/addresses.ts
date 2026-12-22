// Webview 和扩展宿主共用。目标必须是 IP 或 localhost，不将任意域名交给执行端解析。
const host = String.raw`(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[a-f\d:.]+\])`;
const authority = new RegExp(`^(https?://)?(${host})(?::([0-9]{1,5}))?(?=[/?#]|$)`, 'i');
const candidate = new RegExp(String.raw`(?<![\w./@%=-])(?:https?://|(?<!:))${host}(?::\d{1,5})?(?![\w:@%\\-]|\.\w)(?:[/?#][^\s<>"'\x60，。；：？！、（）【】《》“”‘’]*)?`, 'gi');

export function parseAddress(text: string) {
  if (text.length > 8192 || /[\s\\\x00-\x1f\x7f]/.test(text)) return;
  const match = authority.exec(text);
  if (!match || (!match[1] && !match[3]) || match[3] && (+match[3] < 1 || +match[3] > 65535)) return;
  let url: URL;
  try { url = new URL(match[1] ? text : 'http://' + text); }
  catch { return; }
  const name = url.hostname;
  // IPv6 可由 URL 规范化。IPv4 必须逐字匹配，排除缩写、八进制等易误读的写法。
  if (name === 'localhost' || name.startsWith('[') || name === match[2]) return url;
}

export function* findAddresses(text: string) {
  for (const match of text.matchAll(candidate)) {
    if (match[0].length > 8192) continue;
    let label = match[0].replace(/[.,;!?]+$/, '');
    // Markdown 外的说明文字常用括号包住地址，保留路径内部成对的括号。
    for (const [open, close] of [['(', ')'], ['[', ']']]) {
      let extra = label.split(close).length - label.split(open).length;
      while (extra-- > 0 && label.endsWith(close)) label = label.slice(0, -1);
    }
    const url = parseAddress(label);
    if (url) yield { start: match.index, label, url };
  }
}
