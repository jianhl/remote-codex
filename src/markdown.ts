import MarkdownIt from 'markdown-it';
import { parseAddress, findAddresses } from './addresses';

export interface Picture { source: string; alt: string }

function localPictureLink(source: string) {
  if (!source || /^(?:https?:|[/\\]{2})/i.test(source)) return false;
  try { return /\.(?:png|jpe?g|gif|webp)$/i.test(decodeURIComponent(source.split(/[?#]/, 1)[0])); }
  catch { return false; }
}

/**
 * 宿主和浏览器用完全相同的 Markdown 规则给图片编号。模型回复是非可信文本。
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
    const url = !env.inLink && parseAddress(tokens[index].content);
    const html = code(tokens, index, options, env, renderer);
    return url ? addressButton(url, html, env.addresses) : html;
  };
  // markdown-it 对普通链接和图片共用 validateLink。仅扩展本地文件名解析，
  // 并在渲染普通链接时移除非 HTTP(S) 的 href，避免 file:、command: 等协议跳转。
  parser.validateLink = url => http(url) || !!parseAddress(url) || /^(?:file:\/\/\/|[a-z]:(?:\/|%5c)|[^:]+$)/i.test(url);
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
    if (address || localPictureLink(source)) {
      let end = index + 1;
      while (end < tokens.length && tokens[end].type !== 'link_close') end++;
      const label = tokens.slice(index + 1, end);
      if (end < tokens.length && !label.some(t => t.type === 'image')) {
        const ordinal = address ? env.addresses.push(address.href) - 1 :
          env.pictures.push({ source, alt: renderer.renderInlineAsText(label, options, env) || '图片' }) - 1;
        token.tag = tokens[end].tag = 'button';
        token.attrs = [['type', 'button'], ['class', address ? 'address-link' : 'picture-link'], ['data-index', String(ordinal)]];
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
    const html = plain ? renderText(text, addresses) : parser.render(text, { pictures, addresses });
    return { html, pictures, addresses };
  };
}
