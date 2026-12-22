// 按真实回复中的图片顺序发起请求。请求没有文件路径，即使页面被篡改，宿主仍从自己的快照解析。
const $ = id => document.getElementById(id);
const viewer = $('pictureViewer');
const large = viewer.querySelector('img');
const canvas = $('pictureCanvas');
const download = $('downloadPicture');

function downloadName(item) {
  let name = item.name;
  if (!name && item.source) {
    try { name = decodeURIComponent(item.source.split(/[?#]/, 1)[0]).split(/[\\/]/).pop(); }
    catch { /* 仍可使用图片的说明。 */ }
  }
  const stem = (name || item.alt || '图片')
    .replace(/\.(png|jpe?g|gif|webp)$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120) || '图片';
  const extension = item.mime === 'image/jpeg' ? 'jpg' : item.mime.split('/')[1];
  return stem + '.' + extension;
}

export function setupPictures(send, nearLatest) {
  const records = new Map();
  let sequence = 0;
  let pending;
  let showing;
  let opening;
  let cachedBytes = 0;

  function view(item) {
    opening = undefined;
    showing = item;
    viewer.querySelector('span').textContent = large.alt = item.alt;
    large.src = item.url;
    canvas.classList.remove('actual');
    viewer.showModal();
  }
  download.onclick = () => {
    if (!showing?.url) return;
    // VS Code 会接管普通链接的点击。由按钮触发 Blob 下载，文件保存到显示聊天的设备。
    const link = document.createElement('a');
    link.href = showing.url;
    link.download = downloadName(showing);
    link.click();
  };
  $('closePicture').onclick = () => viewer.close();
  large.onclick = () => canvas.classList.toggle('actual');
  viewer.onclick = event => { if (event.target === viewer || event.target === canvas) viewer.close(); };
  viewer.onclose = () => {
    large.removeAttribute('src');
    showing = undefined;
  };

  function unload(item) {
    if (showing === item) viewer.close();
    if (item.url) {
      URL.revokeObjectURL(item.url);
      cachedBytes -= item.bytes;
      item.url = undefined;
    }
  }
  function placeholder(item, reason, outside = false) {
    const button = item.button;
    unload(item);
    if (item.link) {
      if (opening === item) opening = undefined;
      button.disabled = false;
      button.dataset.status = reason ? '（' + reason + '，点击重试）' : '';
      button.title = reason ? reason + '，点击重试' : '预览图片 · ' + item.alt;
      return;
    }
    button.className = 'picture-status';
    button.textContent = item.alt + ' · ' + (reason || '加载中…');
    button.title = outside ? reason : reason ? reason + '，点击重试' : item.alt;
    button.disabled = !reason;
    button.onclick = reason ? () => {
      if (outside) opening = item;
      placeholder(item);
      item.queued = true;
      pump();
    } : null;
  }
  // 每个视图同时只搬运一张图。离开视区较远的图片延迟读取，长对话不会抢占审批消息的带宽。
  function pump() {
    if (pending) return;
    const first = opening?.queued && opening.button.isConnected ? opening : undefined;
    for (const item of first ? [first] : records.values()) {
      if (!item.queued || !item.button.isConnected) continue;
      item.queued = false;
      pending = item;
      item.requestId = ++sequence;
      send({ type: 'picture', requestId: sequence, ...item.request, ...(opening === item && { clicked: true }) });
      return;
    }
  }
  function visibility(entries) {
    for (const entry of entries) {
      const item = records.get(entry.target.dataset.key);
      if (!item || item.button !== entry.target) continue;
      item.visible = entry.isIntersecting;
      if (!item.url && item.button.disabled && item !== pending) item.queued = item.visible;
    }
    pump();
  }
  // 预览区和实时对话有各自的滚动条。以浏览器视口为根时，父元素的 overflow 会提前
  // 裁掉下一排占位符，第一张图撑高表格后容易导致同一排的另一张图不能提前加载。
  const observer = root => new IntersectionObserver(visibility, { root, rootMargin: '320px 0px' });
  const timeline = observer($('scroll'));
  const preview = observer($('preview'));
  const owner = item => item.request.preview ? preview : timeline;

  function mount(el, pictures, context) {
    for (const slot of el.querySelectorAll('span.picture, button.picture-link')) {
      const index = Number(slot.dataset.index);
      const { source, alt, name } = pictures[index];
      const request = { ...context, index };
      // 远端 URL 从不赋给 src，也不在浏览器里请求或让远端主机代理下载。
      if (/^(https?:|\/\/)/i.test(source)) {
        slot.textContent = alt + ' · 未加载外部图片';
        continue;
      }
      const link = slot.classList.contains('picture-link');
      const key = JSON.stringify([request, source, alt, name, link]);
      let item = records.get(key);
      if (!item) {
        const button = link ? slot : document.createElement('button');
        button.type = 'button';
        if (!link) button.dataset.key = key;
        item = { alt, name, source, button, request, link };
        records.set(key, item);
        placeholder(item);
        // 文字链接只在用户点击时读取。连续点击不同链接时只打开最后选中的图片。
        if (link) {
          if (!button.textContent.trim()) button.textContent = alt;
          button.onclick = event => {
            event.stopPropagation();
            if (item.url) return view(item);
            if (opening?.queued) {
              opening.queued = false;
              placeholder(opening);
            }
            opening = item;
            button.disabled = true;
            button.dataset.status = '（加载中…）';
            item.queued = true;
            pump();
          };
        } else owner(item).observe(button);
      }
      // 流式刷新会重建 Markdown。复用按钮及其 img，避免闪烁、重复传输和高度跳变。
      if (!link) slot.replaceChildren(item.button);
      else if (slot !== item.button) slot.replaceWith(item.button);
    }
  }

  function receive(data) {
    if (!pending || pending.requestId !== data.requestId) return;
    const item = pending;
    pending = undefined;
    if (item.button.isConnected) {
      if (!data.bytes || data.error) {
        if (opening === item) opening = undefined;
        placeholder(item, data.error || '无法读取', data.outside);
      }
      else {
        // 释放远离视区的旧资源。用户滚回去时观察器可再次读取。
        for (const previous of records.values()) {
          if (cachedBytes + data.bytes.byteLength <= 24 * 1024 * 1024) break;
          if (previous.url && !previous.visible && previous !== showing) placeholder(previous);
        }
        item.url = URL.createObjectURL(new Blob([data.bytes], { type: data.mime }));
        item.mime = data.mime;
        item.bytes = data.bytes.byteLength;
        cachedBytes += item.bytes;
        const img = new Image();
        const url = item.url;
        img.alt = item.alt;
        img.src = url;
        img.decode().then(() => {
          if (item.url !== url) return;
          if (item.link) {
            item.button.disabled = false;
            item.button.dataset.status = '';
            item.button.title = '预览图片 · ' + item.alt;
            if (opening === item && item.button.isConnected) view(item);
            return;
          }
          // 先解码再替换，更新高度前判断是否在底部，避免阅读历史时被拉回最后一条。
          const follow = !item.request.preview && nearLatest();
          item.button.replaceChildren(img);
          item.button.className = 'picture-thumbnail';
          item.button.title = item.alt + ' · 点击放大';
          item.button.disabled = false;
          item.button.onclick = event => {
            event.preventDefault();
            event.stopPropagation();
            view(item);
          };
          if (opening === item && item.button.isConnected) view(item);
          if (follow) $('scroll').scrollTop = $('scroll').scrollHeight;
        }).catch(() => { if (item.url === url) placeholder(item, '图片解码失败'); });
      }
    }
    pump();
  }

  // 不同时保留已离开的工程、会话或历史页的 Blob。迟到的响应通过递增请求号丢弃。
  function collect(reset = false) {
    for (const [key, item] of records) {
      if (!reset && item.button.isConnected && (!item.request.preview || $('library').open)) continue;
      if (pending === item) pending = undefined;
      if (opening === item) opening = undefined;
      owner(item).unobserve(item.button);
      unload(item);
      records.delete(key);
    }
    pump();
  }
  return { mount, receive, collect };
}
