"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const src = fs.readFileSync(path.join(__dirname, "../outputs/editor/photo-scene.js"), "utf8");
const { render, toSource, toView, rotate, hitTest, translate, resize, selection } =
  vm.runInNewContext(src + "\ncreatePhotoScene()");
const scene = { version: 1, source: { attachmentId: "a".repeat(64) }, width: 900, height: 600, turn: 0,
  crop: { x: 45, y: 33, w: 711, h: 480 }, items: [] };
const base = { size: 8, color: "#ff0000" };
const label = { ...base, id: "label", type: "text", text: "Črpalka", x: 270, y: 205, rotation: 30,
  color: "#ffffff", background: false, size: 30 };
const shape = { ...base, x1: 130, x2: 230, y1: 90, y2: 150 };
const badge = { ...base, type: "number", number: 123, id: "n", x: 115, y: 233, size: 24 };
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, a + " != " + b);
const plain = value => structuredClone(value); // VM prototypes differ from Node's.

// A recording context verifies the render contract without native libraries.
function fixture() {
  const calls = [], stack = [];
  const ctx = {
    globalAlpha: 1,
    save() { stack.push({ ...this }); },
    restore() { Object.assign(this, stack.pop()); },
    measureText(text) {
      return { width: Array.from(text).length * Number(/([\d.]+)px/.exec(this.font)[1]) / 2 };
    }
  };
  for (const method of ["beginPath", "arc", "fill", "stroke", "fillText", "strokeText", "clearRect", "drawImage",
    "setTransform", "scale", "rotate", "translate", "setLineDash", "roundRect", "strokeRect", "moveTo", "lineTo",
    "rect", "ellipse"]) {
    ctx[method] = (...args) => {
      calls.push({ method, args, fill: ctx.fillStyle, stroke: ctx.strokeStyle, width: ctx.lineWidth, alpha: ctx.globalAlpha });
    };
  }
  return { ctx, calls, stack, canvas: { getContext: () => ctx } };
}

test("all four turns preserve the cropped region, inverse coordinates and original annotations", () => {
  const original = { ...scene, items: [label] };
  const expected = [[25, 27], [453, 25], [686, 453], [27, 686]];
  let turned = original;
  for (let i = 0; i < 4; i++) {
    const p = toView(turned, { x: 70, y: 60 });
    assert.deepEqual([p.x, p.y], expected[i]);
    for (const q of [{ x: 0, y: 0 }, { x: 799, y: 532 }, { x: 260.5, y: 133.75 }]) {
      const result = toSource(turned, toView(turned, q));
      near(result.x, q.x);
      near(result.y, q.y);
    }
    const clockwise = rotate(turned, 1);
    assert.deepEqual(plain(rotate(clockwise, -1)), plain(turned));
    turned = clockwise;
  }
  assert.deepEqual(plain(turned), original);
  assert.deepEqual(plain(rotate(original, -1)), plain(rotate(rotate(rotate(original, 1), 1), 1)));
});

test("render keeps the view transform and canvas dimensions in original-only preview, never draws controls on export", () => {
  const { ctx, calls, stack, canvas } = fixture();
  const image = {};
  const view = rotate({ ...scene, items: [label] }, 1);
  render(canvas, image, view, { original: true, selectedId: label.id });
  assert.equal(canvas.width, 480);
  assert.equal(canvas.height, 711);
  assert.deepEqual(calls.map(c => c.method), ["setTransform", "clearRect", "setTransform", "drawImage"]);
  assert.deepEqual(calls[2].args, [0, 1, -1, 0, 513, -45]);
  assert.deepEqual(calls[3].args, [image, 0, 0, 900, 600]);
  render(canvas, image, view);
  assert.ok(calls.some(c => c.method === "fillText"));
  assert.equal(calls.some(c => c.method === "strokeRect"), false);
  assert.equal(calls.some(c => c.method === "roundRect"), false);
  render(canvas, image, view, { selectedId: label.id, scale: .25 });
  assert.equal(calls.filter(c => c.method === "strokeRect").length, 2);
  assert.deepEqual(calls.find(c => c.method === "scale").args, [4, 4]);
  assert.equal(stack.length, 0);
  assert.equal(ctx.globalAlpha, 1);
});

test("electrical rating stays on one line when it fits", () => {
  const { canvas, calls } = fixture();
  render(canvas, {}, { ...scene, items: [{ ...label, size: 20, maxWidth: 130, text: "Dovod 3 × 25 A\nKabel 2,5 mm²" }] });
  assert.deepEqual(calls.filter(c => c.method === "fillText").map(c => c.args[0]), ["Dovod", "3 × 25 A", "Kabel 2,5 mm²"]);
});

test("word wrap, Unicode, manual breaks, contrasting outline and optional background use the same measured bounds", () => {
  const { ctx, calls, canvas } = fixture();
  const text = { ...label, size: 20, maxWidth: 40, background: true,
    text: "čaj žar\r\n\nabcČšđ\nab👩‍🔧c\ne\u0301abc" };
  render(canvas, {}, { ...scene, items: [text] });
  const fills = calls.filter(c => c.method === "fillText");
  const outlines = calls.filter(c => c.method === "strokeText");
  assert.deepEqual(fills.map(c => c.args[0]), ["čaj", "žar", "", "abcČ", "šđ", "ab", "👩‍🔧c", "e\u0301ab", "c"]);
  assert.deepEqual(outlines.map(c => c.args), fills.map(c => c.args));
  assert.ok(outlines.every(c => c.stroke === "#10151b" && c.width >= 3));
  assert.ok(fills.every(c => c.fill === "#ffffff"));
  near(fills[0].args[2], -fills.at(-1).args[2]);
  const box = selection(ctx, text);
  assert.deepEqual(calls.find(c => c.method === "roundRect").args.slice(0, 4), [-box.w / 2, -box.h / 2, box.w, box.h]);
  near(box.w, 40 + 20 * .48);
  near(box.h, fills.length * 25 + 20 * .32);
  const larger = resize(ctx, text, { x: text.x + 10, y: text.y }, { x: text.x + 20, y: text.y }, "resize");
  assert.equal(larger.maxWidth, 40);
  assert.equal(larger.size, 40);
  assert.ok(selection(ctx, larger).h > 2 * box.h);
});

test("selected controls match a rotated label in a rotated crop across screen scales", () => {
  const { ctx } = fixture();
  const view = rotate({ ...scene, items: [label] }, -1);
  for (const scale of [.1, 1, 3]) {
    const box = selection(ctx, label, scale);
    for (const [action, p] of [["resize", box.resize], ["rotate", box.rotate], ["move", label]]) {
      const hit = hitTest(ctx, view, toView(view, p), scale, label.id);
      assert.deepEqual(plain(hit), { id: label.id, action });
    }
  }
  const rotated = resize(ctx, label, { x: 270, y: 100 }, { x: 375, y: 205 }, "rotate");
  near(rotated.rotation, 120);
  const larger = resize(ctx, badge, { x: 116, y: 233 }, { x: 10000, y: 233 });
  assert.equal(larger.size, 2048);
  assert.equal(resize(ctx, badge, { x: 116, y: 233 }, badge).size, .1);
  assert.equal(label.rotation, 30);
});

test("line and marker paths, badges, arrows and hollow shapes render and hit-test in source space", () => {
  const { ctx, canvas, calls } = fixture();
  const arrow = { ...shape, id: "a", type: "arrow" };
  const box = { ...shape, id: "r", type: "rect" };
  const ellipse = { ...shape, id: "e", type: "circle" };
  const pen = { ...base, type: "pen", id: "p", points: [{ x: 340, y: 50 }, { x: 440, y: 150 }] };
  const marker = { ...base, type: "marker", id: "m", points: [{ x: 540, y: 300 }] };
  const view = { ...scene, items: [arrow, box, ellipse, pen, marker, badge] };
  const hit = (x, y) => hitTest(ctx, view, toView(view, { x, y }), 1)?.id;
  render(canvas, {}, view);
  assert.ok(calls.some(c => c.method === "ellipse"));
  assert.ok(calls.some(c => c.method === "fill" && c.alpha > 0 && c.alpha < 1));
  assert.equal(calls.find(c => c.method === "fillText").args[0], "123");
  assert.equal(hit(180, 120), arrow.id, "hollow interiors do not hide the arrow");
  assert.equal(hit(130, 90), box.id);
  assert.equal(hit(180, 90), ellipse.id);
  assert.equal(hit(390, 100), pen.id);
  assert.equal(hit(390, 50), undefined, "path bounding box does not count as ink");
  assert.equal(hit(540, 300), marker.id);
  assert.equal(hit(115, 233), badge.id);
  assert.equal(hit(695, 363), undefined);
  const moved = translate(pen, 10, -5);
  assert.deepEqual(plain(moved.points[0]), { x: 350, y: 45 });
  assert.equal(pen.points[0].x, 340);
  const resized = resize(ctx, moved, { x: 450, y: 145 }, { x: 495, y: 190 });
  assert.ok(resized.points[1].x > moved.points[1].x && resized.size > moved.size);
  assert.deepEqual(plain(translate(arrow, -5, 12)), { ...arrow, x1: 125, y1: 102, x2: 225, y2: 162 });
  const reverse = { ...ellipse, x1: 230, x2: 130 };
  assert.deepEqual(plain(resize(ctx, reverse, { x: 230, y: 150 }, { x: 270, y: 200 })), { ...reverse, x1: 270, y2: 200 });
});
