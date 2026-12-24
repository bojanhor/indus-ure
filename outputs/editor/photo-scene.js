// Annotations always live in the original image, never in the current crop.
// The same orthogonal transform drives canvas drawing and pointer coordinates.
function createPhotoScene() {
  const rad = Math.PI / 180;
  const px = scale => 1 / (scale > 0 ? scale : 1);
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const font = size => "bold " + size + "px system-ui, -apple-system, sans-serif";

  function matrix({ width, height, turn, crop }) {
    const [a, b, c, d, x, y] = [
      [1, 0, 0, 1, 0, 0], [0, 1, -1, 0, height, 0],
      [-1, 0, 0, -1, width, height], [0, -1, 1, 0, 0, width]
    ][turn];
    return [a, b, c, d, x - crop.x, y - crop.y];
  }

  function toView(scene, { x, y }) {
    const [a, b, c, d, dx, dy] = matrix(scene);
    return { x: a * x + c * y + dx, y: b * x + d * y + dy };
  }

  function toSource(scene, { x, y }) {
    const [a, b, c, d, dx, dy] = matrix(scene);
    return { x: a * (x - dx) + b * (y - dy), y: c * (x - dx) + d * (y - dy) };
  }

  function rotate(scene, direction) {
    const { turn, crop: { x, y, w, h } } = scene;
    const width = turn % 2 ? scene.height : scene.width;
    const height = turn % 2 ? scene.width : scene.height;
    const crop = direction > 0
      ? { x: height - y - h, y: x, w: h, h: w }
      : { x: y, y: width - x - w, w: h, h: w };
    return { ...scene, turn: (turn + direction + 4) % 4, crop };
  }

  // Wrap by words first. Only split a single oversized word, and never
  // separate a combining mark or joined emoji when Segmenter is available.
  let segmenter;
  function wrap(context, item) {
    const paragraphs = item.text.split(/\r\n?|\n|\u2028|\u2029/u);
    if (!(item.maxWidth > 0)) return paragraphs;
    const fits = text => context.measureText(text).width <= item.maxWidth;
    const lines = [];
    for (const paragraph of paragraphs) {
      let line = "", space = "";
      // Keep electrical ratings and their units together when possible.
      // Only the visual layout changes, never the editable caption itself.
      const tokens = paragraph.match(/\s+|(?:\d+\s*[×x]\s*)?\d+(?:[.,]\d+)?\s*(?:[kMmunµ]?(?:A|V|W|Ω|F|Hz|VA|Ah|Wh)|mm²?|cm|m|°C|%)(?![\p{L}\p{N}])|\S+/gu) || [];
      for (const token of tokens.flatMap(value => !fits(value) && /^\d/.test(value) ? value.split(/(\s+)/u) : [value])) {
        if (/^\s/u.test(token)) { space = token; continue; }
        if (fits(line + space + token)) {
          line += space + token;
          space = "";
          continue;
        }
        if (line) lines.push(line);
        line = "";
        space = "";
        if (fits(token)) { line = token; continue; }
        if (typeof Intl?.Segmenter === "function") segmenter ||= new Intl.Segmenter("sl", { granularity: "grapheme" });
        const units = segmenter ? segmenter.segment(token) : token;
        for (const unit of units) {
          const glyph = unit.segment || unit;
          if (line && !fits(line + glyph)) { lines.push(line); line = ""; }
          line += glyph;
        }
      }
      lines.push(line);
    }
    return lines;
  }

  function labelLayout(context, item) {
    context.save();
    context.font = font(item.size);
    context.textAlign = "center";
    const lines = item.type === "number" ? [String(item.number)] : wrap(context, item);
    let width = 0;
    for (const line of lines) {
      const m = context.measureText(line);
      width = Math.max(width, m.width, (m.actualBoundingBoxLeft || 0) * 2, (m.actualBoundingBoxRight || 0) * 2);
    }
    context.restore();
    const lineHeight = 1.25 * item.size;
    if (item.type === "number") {
      const diameter = Math.max(1.7 * item.size, width + item.size * .62);
      return { w: diameter, h: diameter, lines, lineHeight };
    }
    return { w: width + item.size * .48, h: lines.length * lineHeight + item.size * .32, lines, lineHeight };
  }

  function bounds(context, item) {
    if (item.type === "text" || item.type === "number") {
      const { w, h } = labelLayout(context, item);
      return { x: item.x - w / 2, y: item.y - h / 2, w, h };
    }
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    const points = item.points || [{ x: item.x1, y: item.y1 }, { x: item.x2, y: item.y2 }];
    if (item.type === "arrow") points.push(...arrowHead(item));
    for (const p of points) {
      left = Math.min(left, p.x);
      right = Math.max(right, p.x);
      top = Math.min(top, p.y);
      bottom = Math.max(bottom, p.y);
    }
    const pad = item.size * (item.type === "marker" ? .5 : .65);
    return { x: left - pad, y: top - pad, w: right - left + 2 * pad, h: bottom - top + 2 * pad };
  }

  function rotated(cx, cy, dx, dy, angle) {
    return { x: cx + Math.cos(angle) * dx - Math.sin(angle) * dy,
      y: cy + Math.sin(angle) * dx + Math.cos(angle) * dy };
  }

  function selection(context, item, scale = 1) {
    const { x, y, w, h } = bounds(context, item);
    const cx = x + w / 2, cy = y + h / 2;
    const rotation = item.rotation || 0;
    const unit = px(scale);
    // Keep a small item movable even with a finger-sized resize target.
    const resize = rotated(cx, cy, Math.max(w / 2, 14 * unit), Math.max(h / 2, 14 * unit), rotation * rad);
    const rotate = item.type === "text" ? rotated(cx, cy, 0, -h / 2 - 26 * unit, rotation * rad) : null;
    return { x, y, w, h, cx, cy, rotation, resize, rotate };
  }

  function contrast(color) {
    const value = Number.parseInt(color.slice(1), 16);
    const brightness = .299 * (value >> 16) + .587 * (value >> 8 & 255) + .114 * (value & 255);
    return brightness >= 145 ? "#101820" : "#ffffff";
  }

  function disc(context, x, y, radius, color) {
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fillStyle = color;
    context.fill();
  }

  function drawLabel(context, item) {
    const { w, h, lines, lineHeight } = labelLayout(context, item);
    context.translate(item.x, item.y);
    context.rotate((item.rotation || 0) * rad);
    context.font = font(item.size);
    context.textAlign = "center";
    context.textBaseline = "middle";
    if (item.type === "number") {
      const ink = contrast(item.color);
      disc(context, 0, 0, w / 2, ink);
      disc(context, 0, 0, w / 2 - item.size * .085, item.color);
      context.fillStyle = ink;
      context.fillText(lines[0], 0, 0);
      return;
    }
    if (item.background) {
      context.fillStyle = "rgba(10,18,26,.76)";
      context.beginPath();
      if (context.roundRect) context.roundRect(-w / 2, -h / 2, w, h, item.size * .2);
      else context.rect(-w / 2, -h / 2, w, h);
      context.fill();
    }
    // Draw the full dark stroke first, even on a padded label. The fill
    // restores fine letter strokes that a thick outline would otherwise hide.
    context.strokeStyle = "#10151b";
    context.fillStyle = item.color || "#ffffff";
    context.lineWidth = item.size * .16;
    lines.forEach((line, i) => {
      const y = (i - (lines.length - 1) / 2) * lineHeight;
      context.strokeText(line, 0, y);
      context.fillText(line, 0, y);
    });
  }

  function arrowHead(item) {
    const dx = item.x2 - item.x1, dy = item.y2 - item.y1;
    const length = Math.min(item.size * 4.5, Math.hypot(dx, dy) * .45);
    const angle = Math.atan2(dy, dx);
    return [-1, 1].map(side => rotated(item.x2, item.y2, -length, side * length * .56, angle));
  }

  function drawShape(context, item) {
    const { type, x1, y1, x2, y2, points, size, color } = item;
    if (type === "marker") context.globalAlpha = .38;
    if (points?.length === 1 || (!points && x1 === x2 && y1 === y2)) {
      const p = points?.[0] || { x: x1, y: y1 };
      if (type !== "marker") disc(context, p.x, p.y, size * .65, contrast(color));
      disc(context, p.x, p.y, size / 2, color);
      return;
    }
    context.beginPath();
    if (points) {
      context.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) context.lineTo(points[i].x, points[i].y);
    } else if (type === "rect") {
      context.rect(x1, y1, x2 - x1, y2 - y1);
    } else if (type === "circle" && x1 !== x2 && y1 !== y2) {
      context.ellipse((x1 + x2) / 2, (y1 + y2) / 2, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 2, 0, 0, 2 * Math.PI);
    } else {
      context.moveTo(x1, y1);
      context.lineTo(x2, y2);
      if (type === "arrow") {
        const [left, right] = arrowHead(item);
        context.moveTo(left.x, left.y);
        context.lineTo(x2, y2);
        context.lineTo(right.x, right.y);
      }
    }
    if (type !== "marker") {
      context.strokeStyle = contrast(color);
      context.lineWidth = size * 1.3;
      context.stroke();
    }
    context.strokeStyle = color;
    context.lineWidth = size;
    context.stroke();
  }

  function drawControls(context, box, scale) {
    const unit = px(scale);
    const { cx, cy, w, h, resize, rotate, rotation } = box;
    const angle = rotation * rad;
    context.save();
    context.translate(cx, cy);
    context.rotate(angle);
    context.strokeStyle = "#ffffff";
    context.lineWidth = unit * 3;
    context.strokeRect(-w / 2, -h / 2, w, h);
    context.setLineDash([6 * unit, 4 * unit]);
    context.strokeStyle = "#00617c";
    context.lineWidth = unit * 2;
    context.strokeRect(-w / 2, -h / 2, w, h);
    context.restore();
    for (const handle of [resize, rotate]) {
      if (!handle) continue;
      const origin = handle === resize ? rotated(cx, cy, w / 2, h / 2, angle) : rotated(cx, cy, 0, -h / 2, angle);
      context.beginPath();
      context.moveTo(origin.x, origin.y);
      context.lineTo(handle.x, handle.y);
      context.lineWidth = unit * 2;
      context.strokeStyle = "#00617c";
      context.stroke();
      context.save();
      context.translate(handle.x, handle.y);
      context.rotate(angle);
      context.scale(unit, unit);
      disc(context, 0, 0, 10, "#ffffff");
      disc(context, 0, 0, 8.5, "#00617c");
      context.beginPath();
      if (handle === rotate) {
        context.arc(0, 0, 4.5, .15 * Math.PI, 1.85 * Math.PI);
        context.lineTo(4, -5);
        context.moveTo(4, -2);
        context.lineTo(1, -2);
      } else {
        context.moveTo(-4, 0);
        context.lineTo(-4, -4);
        context.lineTo(0, -4);
        context.moveTo(-4, -4);
        context.lineTo(4, 4);
        context.lineTo(0, 4);
        context.moveTo(4, 4);
        context.lineTo(4, 0);
      }
      context.strokeStyle = "#ffffff";
      context.lineWidth = 1.7;
      context.stroke();
      context.restore();
    }
  }

  function render(canvas, image, scene, { selectedId = "", scale = 1, original = false } = {}) {
    const { w, h } = scene.crop;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const context = canvas.getContext("2d");
    context.save();
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, w, h);
    context.setTransform(...matrix(scene));
    context.drawImage(image, 0, 0, scene.width, scene.height);
    if (!original) {
      context.lineCap = context.lineJoin = "round";
      let selected;
      for (const item of scene.items) {
        context.save();
        if (item.type === "text" || item.type === "number") drawLabel(context, item);
        else drawShape(context, item);
        context.restore();
        if (item.id === selectedId) selected = item;
      }
      if (selected) drawControls(context, selection(context, selected, scale), scale);
    }
    context.restore();
  }

  function nearLine(point, a, b, radius) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / (dx * dx + dy * dy || 1);
    const part = Math.max(0, Math.min(1, t));
    return Math.hypot(point.x - a.x - part * dx, point.y - a.y - part * dy) <= radius;
  }

  function contains(context, item, point, margin) {
    const { type, x1, y1, x2, y2, points } = item;
    if (type === "text" || type === "number") {
      const { w, h } = labelLayout(context, item);
      if (type === "number") return distance(point, item) <= w / 2 + margin;
      const local = rotated(0, 0, point.x - item.x, point.y - item.y, -item.rotation * rad);
      return Math.abs(local.x) <= w / 2 + margin && Math.abs(local.y) <= h / 2 + margin;
    }
    const pad = item.size / 2 + margin;
    if (points) {
      return points.some((p, i) => nearLine(point, points[i - 1] || p, p, pad));
    }
    if (type === "arrow") {
      const tip = { x: x2, y: y2 };
      return nearLine(point, { x: x1, y: y1 }, tip, pad) || arrowHead(item).some(end => nearLine(point, end, tip, pad));
    }
    const x = Math.abs(point.x - (x1 + x2) / 2), y = Math.abs(point.y - (y1 + y2) / 2);
    const w = Math.abs(x2 - x1) / 2, h = Math.abs(y2 - y1) / 2;
    if (x > w + pad || y > h + pad) return false;
    // Hollow interiors are draggable, but never mask another visible mark.
    if (type === "circle") {
      if (Math.hypot(x / (w + pad), y / (h + pad)) > 1) return false;
      if (w <= pad || h <= pad || Math.hypot(x / (w - pad), y / (h - pad)) >= 1) return true;
    } else if (x >= w - pad || y >= h - pad) return true;
    return "interior";
  }

  function hitTest(context, scene, viewPoint, scale = 1, selectedId = "", touchPixels = 22) {
    const point = toSource(scene, viewPoint);
    const selected = scene.items.find(item => item.id === selectedId);
    const unit = px(scale);
    if (selected) {
      const box = selection(context, selected, scale);
      if (box.rotate && distance(point, box.rotate) <= 16 * unit) return { id: selectedId, action: "rotate" };
      if (distance(point, box.resize) <= 16 * unit) return { id: selectedId, action: "resize" };
    }
    let fallback = null;
    for (let i = scene.items.length - 1; i >= 0; i--) {
      const item = scene.items[i];
      const hit = contains(context, item, point, touchPixels / 3 * unit);
      if (hit === true) return { id: item.id, action: "move" };
      if (hit && !fallback) fallback = { id: item.id, action: "move" };
    }
    return fallback;
  }

  function translate(item, dx, dy) {
    if (item.points) return { ...item, points: item.points.map(p => ({ x: p.x + dx, y: p.y + dy })) };
    if (item.x !== undefined) return { ...item, x: item.x + dx, y: item.y + dy };
    return { ...item, x1: item.x1 + dx, y1: item.y1 + dy, x2: item.x2 + dx, y2: item.y2 + dy };
  }

  function resize(context, item, start, point, action = "resize") {
    const dx = point.x - start.x, dy = point.y - start.y;
    const limited = value => Math.max(.1, Math.min(2048, value));
    if (action === "move") return translate(item, dx, dy);
    if (action === "rotate" && item.type === "text") {
      const angle = p => Math.atan2(p.y - item.y, p.x - item.x) / rad;
      const degrees = item.rotation + angle(point) - angle(start);
      return { ...item, rotation: ((degrees + 180) % 360 + 360) % 360 - 180 };
    }
    if (item.type === "text" || item.type === "number") {
      // Text width is a layout constraint, not a zoom factor. Keep it
      // fixed and reflow at the new size on both drawing and selection.
      const before = distance(start, item);
      return { ...item, size: before ? limited(item.size * distance(point, item) / before) : item.size };
    }
    if (item.points) {
      const box = bounds(context, item);
      const anchor = { x: box.x, y: box.y };
      const k = Math.max(.01, distance(point, anchor) / (distance(start, anchor) || 1));
      const points = item.points.map(p => ({ x: box.x + k * (p.x - box.x), y: box.y + k * (p.y - box.y) }));
      return { ...item, points, size: limited(item.size * k) };
    }
    // Preserve arrow direction and handle shapes originally drawn backwards.
    const x = item.x1 > item.x2 ? "x1" : "x2";
    const y = item.y1 > item.y2 ? "y1" : "y2";
    return { ...item, [x]: item[x] + dx, [y]: item[y] + dy };
  }

  return { render, toSource, toView, rotate, hitTest, translate, resize, selection };
}
