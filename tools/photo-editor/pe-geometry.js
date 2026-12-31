/* Where a text or a shape is, and what moving, sizing and turning make of it. Global peGeometry,
   module.exports in node: plain numbers, no page in here.

   A frame is { x, y, w, h, angle }: a box by its middle, its size and its turn in degrees, clockwise. Points
   and frames are in pixels of the full-size photo. A side or corner is [sx, sy], each -1, 0 or 1: [1, 1] is
   the lower right corner of a box that is not turned. */
const peGeometry = (() => {
  'use strict';

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function turned({ x, y }, angle) {
    const a = angle * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    return { x: x * c - y * s, y: x * s + y * c };
  }

  /** A point of the photo as seen from the middle of the frame, with the frame upright; and back. */
  const toFrame = (f, p) => turned({ x: p.x - f.x, y: p.y - f.y }, -f.angle);
  function toPhoto(f, p) {
    const q = turned(p, f.angle);
    return { x: f.x + q.x, y: f.y + q.y };
  }

  const cornerOf = (f, [sx, sy]) => toPhoto(f, { x: sx * f.w / 2, y: sy * f.h / 2 });

  /** -180 up to, not including, 180 */
  const normal = angle => ((angle + 180) % 360 + 360) % 360 - 180;

  /** Is the point in the frame, or not further than `reach` from it? kind: 'box', 'ellipse', or 'frame' and
      'ring' for the same without a filling, of which only the line counts; line = its width. */
  function contains(f, point, reach, kind = 'box', line = 0) {
    const p = toFrame(f, point), x = Math.abs(p.x), y = Math.abs(p.y);
    const inside = grow => {
      const a = f.w / 2 + grow, b = f.h / 2 + grow;
      if (a <= 0 || b <= 0) return false;
      return kind === 'box' || kind === 'frame' ? x <= a && y <= b : (x / a) ** 2 + (y / b) ** 2 <= 1;
    };
    const hollow = kind === 'frame' || kind === 'ring';
    return inside(reach + line / 2) && !(hollow && inside(-reach - line / 2));
  }

  /** The frame after its side or corner was dragged to `point`. The opposite one stays where it is.
      @param {{keepShape?:boolean, least?:number}} options  least = the smallest width and height */
  function resized(f, [sx, sy], point, { keepShape = false, least = 1 } = {}) {
    const p = toFrame(f, point), far = { x: -sx * f.w / 2, y: -sy * f.h / 2 };
    let { w, h } = f;
    if (keepShape) {
      // Only the way along the diagonal counts, so that the size does not jump between the two sides.
      const along = { x: sx * f.w, y: sy * f.h };
      const wanted = ((p.x - far.x) * along.x + (p.y - far.y) * along.y) / (along.x ** 2 + along.y ** 2);
      const factor = Math.max(wanted, Math.min(1, least / Math.min(f.w, f.h)));
      w *= factor;
      h *= factor;
    } else {
      if (sx) w = Math.max(least, (p.x - far.x) * sx);
      if (sy) h = Math.max(least, (p.y - far.y) * sy);
    }
    return { ...f, ...toPhoto(f, { x: far.x + sx * w / 2, y: far.y + sy * h / 2 }), w, h };
  }

  /** The angle that is meant: a multiple of 45 degrees when it is close to one, or of 15 when `strict`. */
  function snapAngle(angle, strict = false) {
    const step = strict ? 15 : 45, near = Math.round(angle / step) * step;
    return normal(strict || Math.abs(angle - near) <= 3 ? near : angle);
  }

  /** The frame after the pointer went from one point to another around its middle. */
  function rotated(f, from, to, strict) {
    const direction = p => Math.atan2(p.y - f.y, p.x - f.x) * 180 / Math.PI;
    return { ...f, angle: snapAngle(f.angle + direction(to) - direction(from), strict) };
  }

  /** `point`, moved so that the way to it from `from` is level, upright or diagonal. */
  function straight(from, point) {
    const dx = point.x - from.x, dy = point.y - from.y, step = Math.PI / 4;
    const a = Math.round(Math.atan2(dy, dx) / step) * step, length = dx * Math.cos(a) + dy * Math.sin(a);
    return { x: from.x + length * Math.cos(a), y: from.y + length * Math.sin(a) };
  }

  /** `point`, moved so that the box from `from` to it is a square. */
  function square(from, point) {
    const dx = point.x - from.x, dy = point.y - from.y, side = Math.max(Math.abs(dx), Math.abs(dy));
    return { x: from.x + (dx < 0 ? -side : side), y: from.y + (dy < 0 ? -side : side) };
  }

  /** The upright box around a turned frame, by half its width and height. */
  function reachOf({ w, h, angle }) {
    const a = angle * Math.PI / 180, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
    return { x: (w * c + h * s) / 2, y: (w * s + h * c) / 2 };
  }

  /** The middle stays on the photo, so that nothing gets lost outside. */
  const kept = (f, { width, height }) => ({ ...f, x: clamp(f.x, 0, width), y: clamp(f.y, 0, height) });

  /** Puts a frame exactly in the middle or against the border of the photo when it is within `reach` of that.
      -> { frame, x, y }: x and y say where on the photo the lines are that it is aligned to, or null */
  function snapped(f, { width, height }, reach) {
    const half = reachOf(f);
    const align = (at, extent, length) => {
      const best = [[length / 2, length / 2], [extent, 0], [length - extent, length]]
        .map(([to, line]) => ({ to, line, away: Math.abs(at - to) })).sort((a, b) => a.away - b.away)[0];
      return best.away <= reach ? best : { to: at, line: null };
    };
    const x = align(f.x, half.x, width), y = align(f.y, half.y, height);
    return { frame: { ...f, x: x.to, y: y.to }, x: x.line, y: y.line };
  }

  /* ── cropping: the frame is upright and stays on the photo ── */

  /** The largest frame of this shape, width to height, in the middle of the photo. */
  function largest({ width, height }, ratio) {
    const w = Math.min(width, height * ratio);
    return { x: width / 2, y: height / 2, w, h: w / ratio, angle: 0 };
  }

  const inside = (f, { width, height }) => ({
    ...f, x: clamp(f.x, f.w / 2, Math.max(f.w / 2, width - f.w / 2)), y: clamp(f.y, f.h / 2, Math.max(f.h / 2, height - f.h / 2)),
  });

  /** resized() for a frame that may touch the borders of the photo and not cross them. */
  function resizedInside(f, side, point, { width, height }, options = {}) {
    const keepShape = !!options.keepShape && !side.includes(0), { least = 1 } = options;
    const p = { x: clamp(point.x, 0, width), y: clamp(point.y, 0, height) };
    const next = resized(f, side, p, { keepShape, least });
    if (!keepShape) return inside({ ...next, w: Math.min(next.w, width), h: Math.min(next.h, height) }, { width, height });
    const [sx, sy] = side, far = cornerOf(f, [-sx, -sy]);
    const room = [sx > 0 ? width - far.x : far.x, sy > 0 ? height - far.y : far.y];
    const factor = Math.min(1, room[0] / next.w, room[1] / next.h), w = next.w * factor, h = next.h * factor;
    return { ...f, x: far.x + sx * w / 2, y: far.y + sy * h / 2, w, h };
  }

  /** How much a photo that is turned by a few degrees has to grow to fill its place without empty corners.
      One pixel more on each side, because the border of a turned picture is half transparent. */
  function coverFactor({ width, height }, angle) {
    if (!angle) return 1;
    const a = Math.abs(angle) * Math.PI / 180;
    return Math.max(Math.cos(a) + Math.sin(a) * height / width, Math.cos(a) + Math.sin(a) * width / height) * (1 + 2 / Math.min(width, height));
  }

  /* ── a photo that is turned, mirrored or scaled as a whole ── */

  /** Where a point goes. map = { from, to: the same point before and after, mirror: 'x' or 'y', angle, scale } */
  function mapPoint(point, { from, to, mirror = '', angle = 0, scale = 1 }) {
    const x = (point.x - from.x) * (mirror === 'x' ? -scale : scale), y = (point.y - from.y) * (mirror === 'y' ? -scale : scale);
    const p = turned({ x, y }, angle);
    return { x: to.x + p.x, y: to.y + p.y };
  }

  function mapFrame(f, map) {
    const { mirror = '', angle = 0, scale = 1 } = map;
    return { ...mapPoint(f, map), w: f.w * scale, h: f.h * scale, angle: normal((mirror ? -f.angle : f.angle) + angle) };
  }

  /** Is any part of the frame on the photo? */
  function touches(f, { width, height }) {
    const half = reachOf(f);
    return f.x + half.x > 0 && f.y + half.y > 0 && f.x - half.x < width && f.y - half.y < height;
  }

  /* ── where a photo went: [a, b, c, d, e, f] as for a canvas ── */

  const SAME = Object.freeze([1, 0, 0, 1, 0, 0]);

  /** First `inner`, then `outer`. */
  function compose([a, b, c, d, e, f], [A, B, C, D, E, F]) {
    return [a * A + c * B, b * A + d * B, a * C + c * D, b * C + d * D, a * E + c * F + e, b * E + d * F + f];
  }

  /** The same for photos of any size: each side of both, from and to, counts as 1. */
  function relative([a, b, c, d, e, f], from, to) {
    return [a * from.width / to.width, b * from.width / to.height, c * from.height / to.width, d * from.height / to.height, e / to.width, f / to.height];
  }

  /* ── zooming: `frame` is what the user looks through, `fit` the size of the whole photo in it. The centre and
        a spot are parts of the photo, 0 to 1. A point is in pixels of the frame ── */

  const eachAxis = of => ({ x: of('x', 'width'), y: of('y', 'height') });

  /** The centre moved so that the photo fills the frame; in the middle where it is smaller. */
  const keptCentre = (centre, zoom, frame, fit) => eachAxis((axis, side) => {
    const half = frame[side] / 2 / (fit[side] * zoom);
    return half >= 0.5 ? 0.5 : clamp(centre[axis], half, 1 - half);
  });

  const spotAt = (point, centre, zoom, frame, fit) => eachAxis((axis, side) => centre[axis] + (point[axis] - frame[side] / 2) / (fit[side] * zoom));

  /** The centre that brings a spot of the photo to a point. */
  const centreFor = (spot, point, zoom, frame, fit) => eachAxis((axis, side) => spot[axis] + (frame[side] / 2 - point[axis]) / (fit[side] * zoom));

  /** How far the corner of the enlarged photo is from where it is without zoom. */
  const stageOffset = (centre, zoom, fit) => eachAxis((axis, side) => fit[side] * (0.5 - centre[axis] * zoom));

  const api = Object.freeze({
    toFrame, toPhoto, cornerOf, normal, contains, resized, rotated, snapAngle, straight, square, kept, snapped,
    largest, inside, resizedInside, coverFactor, mapPoint, mapFrame, touches,
    SAME, compose, relative, keptCentre, spotAt, centreFor, stageOffset,
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
