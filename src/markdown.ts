import MarkdownIt from 'markdown-it';
import { parseAddress, findAddresses } from './addresses';
import { parseFileLink, type FileLink } from './fileLinks';

export interface Picture { source: string; alt: string }

function localPictureLink(source: string) {
  if (!source || /^(?:https?:|[/\\]{2})/i.test(source)) return false;
  try { return /\.(?:png|jpe?g|gif|webp)$/i.test(decodeURIComponent(source.split(/[?#]/, 1)[0])); }
  catch { return false; }
}

/**
 * 宿主和浏览器用完全相同的 Markdown 规则给图片、文件和地址分别编号。模型回复是非可信文本。
 * 不允许 HTML，也不把模型提供的 URL 直接填到 img.src。图片位只包含递增序号。
 * 这样即便回复嵌套在表格、引用或普通链接内，浏览器也不会提前发出请求。
 */
export function createMarkdown(highlight?: (code: string, lang: string) => string) {
  const parser = new MarkdownIt({ html: false, linkify: false, highlight });
  const http = (url: string) => /^https?:\/\//i.test(url);
  const escape = parser.utils.escapeHtml;
  function addressButton(url: URL, html: string, addresses: string[]) {
    const index = addresses.push(url.href) - 1;
    return '<button type="button" class="address-link" data-index="' + index + '">' + html + '</button>';
  }
  function renderText(text: string, addresses: string[]) {
    let from = 0, html = '';
    for (const { start, label, url } of findAddresses(text)) {
      html += escape(text.slice(from, start)) + addressButton(url, escape(label), addresses);
      from = start + label.length;
    }
    return html + escape(text.slice(from));
  }
  parser.renderer.rules.text = (tokens, index, _options, env) => {
    const text = tokens[index].content;
    return env.inLink ? escape(text) : renderText(text, env.addresses);
  };
  const code = parser.renderer.rules.code_inline!;
  parser.renderer.rules.code_inline = (tokens, index, options, env, renderer) => {
    const html = code(tokens, index, options, env, renderer);
    if (env.inLink) return html;
    const text = tokens[index].content;
    const url = parseAddress(text);
    if (url) return addressButton(url, html, env.addresses);
    const file = parseFileLink(text, true);
    if (!file) return html;
    const ordinal = env.files.push(file) - 1;
    return '<button type="button" class="file-link" data-index="' + ordinal + '">' + html + '</button>';
  };
  // 兼容回复中没有用 <> 包住的带空格文件名。保留标准的链接标题、网页、代码块等解析规则。
  const destination = parser.helpers.parseLinkDestination;
  const parseLinkDestination: typeof destination = (text, start, max) => {
    const result = destination(text, start, max);
    if (!result.ok || text[start] === '<' || text[result.pos] !== ' ') return result;
    const extra = /^ +[^()\[\]<>"'\n]+(?=\))/.exec(text.slice(result.pos, Math.min(max, start + 8192)))?.[0].trimEnd();
    if (!extra) return result;
    const pos = result.pos + extra.length;
    const str = parser.utils.unescapeAll(text.slice(start, pos));
    const file = parseFileLink(parser.normalizeLink(str));
    return file && /\.[\w-]+$/.test(file.path) ? { ok: true, pos, str } : result;
  };
  Object.assign(parser.helpers, { parseLinkDestination });
  parser.validateLink = url => http(url) || !!parseAddress(url) || !url.includes(':') || !!parseFileLink(url);
  parser.renderer.rules.link_close = (tokens, index, options, env, renderer) => {
    env.inLink = false;
    return renderer.renderToken(tokens, index, options);
  };
  parser.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
    env.inLink = true;
    const token = tokens[index];
    const source = token.attrGet('href') ?? '';
    const address = parseAddress(source);
    if (!http(source)) token.attrs = null;
    // [查看效果](截图.png) 保留原来的文字和行内格式。链接中已有缩略图时交给 image 处理。
    const picture = localPictureLink(source);
    const file = !address && !picture && !http(source) && parseFileLink(source);
    if (address || picture || file) {
      let end = index + 1;
      while (end < tokens.length && tokens[end].type !== 'link_close') end++;
      const label = tokens.slice(index + 1, end);
      if (end < tokens.length && !label.some(t => t.type === 'image')) {
        const ordinal = address ? env.addresses.push(address.href) - 1 : file ? env.files.push(file) - 1 :
          env.pictures.push({ source, alt: renderer.renderInlineAsText(label, options, env) || '图片' }) - 1;
        token.tag = tokens[end].tag = 'button';
        const name = address ? 'address-link' : file ? 'file-link' : 'picture-link';
        token.attrs = [['type', 'button'], ['class', name], ['data-index', String(ordinal)]];
      }
    }
    return renderer.renderToken(tokens, index, options);
  };
  parser.renderer.rules.image = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    const pictures: Picture[] = env.pictures;
    const alt = renderer.renderInlineAsText(token.children ?? [], options, env) || '图片';
    const source = token.attrGet('src') ?? '';
    const ordinal = pictures.push({ source, alt }) - 1;
    return '<span class="picture" data-index="' + ordinal + '"></span>';
  };
  return (text: string, plain = false) => {
    const pictures: Picture[] = [];
    const addresses: string[] = [];
    const files: FileLink[] = [];
    const html = plain ? renderText(text, addresses) : parser.render(text, { pictures, addresses, files });
    return { html, pictures, addresses, files };
  };
}
