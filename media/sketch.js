// 草图只在当前 Webview 的内存中编辑。使用笔画记录实现撤销，避免每次落笔都复制整幅位图。
const $ = id => document.getElementById(id);
export function setupSketch(save) {
  const modal = $('sketchDialog');
  const canvas = $('sketch');
  const ctx = canvas.getContext('2d', { alpha: false });
  let strokes = [];
  let pointer;
  let erase = false;
  let editing;

  function choose(value) {
    erase = value;
    $('pen').setAttribute('aria-pressed', String(!erase));
    $('eraser').setAttribute('aria-pressed', String(erase));
  }
  function line(stroke, from, to) {
    ctx.lineCap = 'round';
    ctx.strokeStyle = stroke.erase ? '#fff' : '#192232';
    ctx.lineWidth = stroke.erase ? 30 : 5;
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
  }
  function controls() {
    $('undoSketch').disabled = !strokes.length;
    $('resetSketch').disabled = $('saveSketch').disabled = !strokes.some(s => !s.erase);
  }
  function redraw() {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (const s of strokes) s.points.forEach((point, i) => line(s, s.points[i - 1] || point, point));
    controls();
  }
  function draw(e) {
    if (pointer !== e.pointerId) return;
    const rect = canvas.getBoundingClientRect();
    const point = { x: (e.clientX - rect.left) * canvas.width / rect.width,
      y: (e.clientY - rect.top) * canvas.height / rect.height };
    const s = strokes.at(-1);
    line(s, s.points.at(-1) || point, point);
    s.points.push(point);
  }
  canvas.onpointerdown = e => {
    if (pointer !== undefined || e.button !== 0) return;
    pointer = e.pointerId;
    canvas.setPointerCapture(pointer);
    strokes.push({ erase, points: [] });
    draw(e);
    controls();
  };
  canvas.onpointermove = draw;
  canvas.onlostpointercapture = () => { pointer = undefined; };
  $('pen').onclick = () => choose(false);
  $('eraser').onclick = () => choose(true);
  $('undoSketch').onclick = () => { strokes.pop(); redraw(); };
  $('resetSketch').onclick = () => { strokes = []; redraw(); };
  $('cancelSketch').onclick = () => modal.close();
  $('saveSketch').onclick = () => {
    const result = { type: 'sketch', url: canvas.toDataURL('image/png'), strokes };
    if (save(result, editing)) modal.close();
  };
  modal.onclose = () => { editing = pointer = undefined; strokes = []; $('prompt').focus(); };
  return prior => {
    editing = prior;
    strokes = prior ? [...prior.strokes] : [];
    choose(false);
    redraw();
    modal.showModal();
  };
}
