import MarkdownIt from 'markdown-it';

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
  // markdown-it 对普通链接和图片共用 validateLink。仅扩展本地文件名解析，
  // 并在渲染普通链接时移除非 HTTP(S) 的 href，避免 file:、command: 等协议跳转。
  parser.validateLink = url => http(url) || /^(?:file:\/\/\/|[a-z]:(?:\/|%5c)|[^:]+$)/i.test(url);
  parser.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    const source = token.attrGet('href') ?? '';
    if (!http(source)) token.attrs = null;
    // [查看效果](截图.png) 保留原来的文字和行内格式。链接中已有缩略图时交给 image 处理。
    if (localPictureLink(source)) {
      let end = index + 1;
      while (end < tokens.length && tokens[end].type !== 'link_close') end++;
      const label = tokens.slice(index + 1, end);
      if (end < tokens.length && !label.some(t => t.type === 'image')) {
        const alt = renderer.renderInlineAsText(label, options, env) || '图片';
        const ordinal = env.pictures.push({ source, alt }) - 1;
        token.tag = tokens[end].tag = 'button';
        token.attrs = [['type', 'button'], ['class', 'picture-link'], ['data-index', String(ordinal)]];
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
  return (text: string) => {
    const pictures: Picture[] = [];
    const html = parser.render(text, { pictures });
    return { html, pictures };
  };
}
