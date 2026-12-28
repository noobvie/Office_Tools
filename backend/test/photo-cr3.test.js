'use strict';

// js/photo-cr3.js: finding the camera's JPEG in a Canon CR3 and wrapping it with orientation
// and colour profile. The CR3 is built here box by box, so these tests prove that the parser
// follows the layout described in that file and survives hostile input; they cannot prove
// what a given camera writes.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { parse, jpegBlob, isCr3 } = require('../../js/photo-cr3.js');

const NOT_CR3 = /not a Canon CR3/;
const DAMAGED = /damaged or incomplete/;

/* ---- fixture ---- */

const u16 = (n, le) => { const b = Buffer.alloc(2); le ? b.writeUInt16LE(n) : b.writeUInt16BE(n); return b; };
const u32 = (n, le) => { const b = Buffer.alloc(4); le ? b.writeUInt32LE(n) : b.writeUInt32BE(n); return b; };
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const zeros = n => Buffer.alloc(n);
const cat = (...parts) => Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : p)));

const box = (type, ...payload) => { const p = cat(...payload); return cat(u32(p.length + 8), type, p); };
const box64 = (type, ...payload) => { const p = cat(...payload); return cat(u32(1), type, u64(p.length + 16), p); };
const uuid = (id, ...payload) => box('uuid', Buffer.from(id, 'hex'), ...payload);
const CANON = '85c0b687820f11e08111f4ce462b6a48';
const PREVIEW = 'eaf42b5e1c984b88b9fbb7dc406e4d16';

/** A TIFF block with one SHORT tag after an unrelated one. */
const tiff = (tag, value, le = true) => cat(le ? 'II' : 'MM', u16(42, le), u32(8, le), u16(2, le),
  u16(0x0100, le), u16(3, le), u32(1, le), u16(77, le), zeros(2),
  u16(tag, le), u16(3, le), u32(1, le), u16(value, le), zeros(2), u32(0, le));

/** Recognisable JPEG-like bytes: SOI, DQT marker, filler, EOI. */
const jpeg = (length, fill = 0x55) => { const b = Buffer.alloc(length, fill); b.set([0xff, 0xd8, 0xff, 0xdb], 0); b.set([0xff, 0xd9], length - 2); return b; };

function trak({ kind = 'JPEG', w = 6000, h = 4000, size, offset, count = 1, table = false, co64 = true, entry = 'CRAW' }) {
  const fields = zeros(82);
  fields.writeUInt16BE(w, 24);
  fields.writeUInt16BE(h, 26);
  const sizes = table ? cat(u32(0), u32(count), ...Array.from({ length: count }, () => u32(size))) : cat(u32(size), u32(count));
  return box('trak', box('tkhd', zeros(80)), box('mdia', box('mdhd', zeros(24)), box('minf', box('stbl',
    box('stsd', zeros(4), u32(1), box(entry, fields, box(kind, zeros(8)), box('free'))),
    box('stsz', zeros(4), sizes),
    co64 ? box('co64', zeros(4), u32(1), u64(offset)) : box('stco', zeros(4), u32(1), u32(offset))))));
}

/** A whole file. `images` land in mdat; each becomes a track unless `offset` overrides where it points. */
function cr3({ brand = 'crx ', cmt1 = tiff(0x0112, 1), cmt2 = tiff(0xa001, 1), images = [{ data: jpeg(500) }], preview, previewSize, mdat = box, before = [] } = {}) {
  const build = base => {
    let at = base;
    const tracks = images.map(({ data, ...opt }) => {
      const t = trak({ size: data.length, offset: at, ...opt });
      at += data.length;
      return t;
    });
    const parts = [box('ftyp', brand, u32(1), brand, 'isom'), ...before,
      box('moov', uuid(CANON, box('CNCV', 'CanonCR3'), box('CMT1', cmt1), box('CMT2', cmt2)), box('mvhd', zeros(100)), ...tracks)];
    if (preview) {
      parts.push(uuid(PREVIEW, zeros(4), u32(1), box('PRVW', zeros(4), u16(1), u16(1620), u16(1080), u16(1),
        u32(previewSize ?? preview.length), preview)));
    }
    return cat(...parts);
  };
  const head = build(0).length + (mdat === box64 ? 16 : 8);          // offsets have a fixed width
  return cat(build(head), mdat('mdat', ...images.map(i => i.data)));
}

const blobOf = bytes => new Blob([bytes]);
const bytesOf = async blob => Buffer.from(await blob.arrayBuffer());
const parsed = options => parse(blobOf(cr3(options)));

/** The bytes a source points at. */
const at = (file, source) => file.subarray(source.offset, source.offset + source.size);

/* ---- tests ---- */

describe('finding the JPEG', () => {
  test('size, position and dimensions, for every way of writing them', async () => {
    const data = jpeg(500, 0x31);
    for (const table of [false, true]) {
      for (const co64 of [true, false]) {
        for (const mdat of [box, box64]) {
          const file = cr3({ images: [{ data, table, co64 }], mdat });
          const info = await parse(blobOf(file));
          assert.deepEqual({ w: info.jpeg.width, h: info.jpeg.height, count: info.jpeg.count }, { w: 6000, h: 4000, count: 1 });
          assert.deepEqual(at(file, info.jpeg), data, `table=${table} co64=${co64}`);
          assert.deepEqual([info.orientation, info.colorSpace, info.preview, info.hevc], [1, 1, null, false]);
        }
      }
    }
  });
  test('the largest JPEG track wins; raw and metadata tracks are ignored', async () => {
    const big = jpeg(700, 0x32);
    const file = cr3({ images: [
      { data: jpeg(300), w: 1620, h: 1080 },
      { data: big, w: 8192, h: 5464 },
      { data: jpeg(400), w: 320, h: 214 },
      { data: jpeg(400), w: 9999, h: 9999, kind: 'CMP1' },
      { data: jpeg(400), w: 9999, h: 9999, entry: 'CTMD' },
    ] });
    const info = await parse(blobOf(file));
    assert.equal(info.jpeg.width, 8192);
    assert.deepEqual(at(file, info.jpeg), big);
  });
  test('64-bit and "to the end" box sizes at the top level', async () => {
    assert.ok((await parsed({ before: [box64('free', zeros(10))] })).jpeg);
    const file = cr3();
    file.writeUInt32BE(0, file.indexOf('mdat') - 4);
    assert.ok((await parse(blobOf(file))).jpeg);
  });
  test('a roll file reports its count and gives the first photo', async () => {
    const photo = jpeg(500, 0x33);
    for (const table of [false, true]) {
      const file = cr3({ images: [{ data: cat(photo, jpeg(500), jpeg(500)), size: 500, count: 3, table }] });
      const info = await parse(blobOf(file));
      assert.equal(info.jpeg.count, 3);
      assert.deepEqual(at(file, info.jpeg), photo);
    }
  });
  test('no full-size JPEG: the preview is found', async () => {
    const preview = jpeg(222, 0x34);
    const file = cr3({ images: [{ data: jpeg(300), kind: 'CMP1' }], preview });
    const info = await parse(blobOf(file));
    assert.equal(info.jpeg, null);
    assert.equal(info.hevc, false);
    assert.deepEqual([info.preview.width, info.preview.height], [1620, 1080]);
    assert.deepEqual(at(file, info.preview), preview);
  });
  test('an HDR file has neither, and says HEVC', async () => {
    const info = await parsed({ images: [{ data: zeros(300), kind: 'HEVC' }], preview: Buffer.alloc(200, 1) });
    assert.deepEqual([info.jpeg, info.preview, info.hevc], [null, null, true]);
  });
  test('a preview larger than its box is refused', async () => {
    assert.equal((await parsed({ preview: jpeg(200), previewSize: 201 })).preview, null);
  });
  test('data that does not start like a JPEG is not offered as one', async () => {
    assert.equal((await parsed({ images: [{ data: zeros(300) }] })).jpeg, null);
  });
});

describe('orientation and colour space', () => {
  test('both byte orders', async () => {
    for (const le of [true, false]) {
      for (const o of [1, 3, 6, 8]) assert.equal((await parsed({ cmt1: tiff(0x0112, o, le) })).orientation, o);
      assert.equal((await parsed({ cmt2: tiff(0xa001, 65535, le) })).colorSpace, 65535);
    }
  });
  test('missing, absurd or broken metadata means upright and sRGB, not a failure', async () => {
    const lie = tiff(0x0112, 6);
    lie.writeUInt32LE(0xfffffff0, 4);                                   // directory far outside
    const many = tiff(0x0111, 6);
    many.writeUInt16LE(65535, 8);                                       // more entries than bytes
    for (const cmt1 of [tiff(0x0112, 0), tiff(0x0112, 9), tiff(0x0112, 65535), tiff(0x0113, 6), lie, many, zeros(0), zeros(3)]) {
      const info = await parsed({ cmt1, cmt2: cmt1 });
      assert.equal(info.orientation, 1);
      assert.equal(info.colorSpace, 1);
      assert.ok(info.jpeg);
    }
  });
});

describe('the JPEG we hand out', () => {
  /** Segments up to the first one that is not ours. */
  function readSegments(b) {
    const out = [];
    let pos = 2;
    while (b[pos] === 0xff && (b[pos + 1] === 0xe1 || b[pos + 1] === 0xe2)) {
      const length = b.readUInt16BE(pos + 2);
      out.push({ marker: b[pos + 1], body: b.subarray(pos + 4, pos + 2 + length) });
      pos += 2 + length;
    }
    return { segments: out, rest: b.subarray(pos) };
  }

  test('orientation in front, the camera bytes unchanged behind it', async () => {
    const data = jpeg(500, 0x35);
    for (const o of [1, 3, 6, 8]) {
      const blob = blobOf(cr3({ cmt1: tiff(0x0112, o), images: [{ data }] }));
      const out = jpegBlob(blob, await parse(blob));
      assert.equal(out.type, 'image/jpeg');
      const bytes = await bytesOf(out);
      assert.equal(bytes.readUInt16BE(0), 0xffd8);
      const { segments, rest } = readSegments(bytes);
      assert.equal(segments.length, 1);
      const exif = segments[0].body;
      assert.equal(exif.toString('latin1', 0, 8), 'Exif\0\0MM');
      assert.equal(exif.readUInt16BE(6 + 8), 1, 'one directory entry');
      assert.deepEqual([exif.readUInt16BE(16), exif.readUInt16BE(18), exif.readUInt32BE(20), exif.readUInt16BE(24)], [0x0112, 3, 1, o]);
      assert.deepEqual(rest, data.subarray(2));
    }
  });
  test('an Adobe RGB photo also gets a well-formed profile', async () => {
    const data = jpeg(500);
    const blob = blobOf(cr3({ cmt2: tiff(0xa001, 65535), images: [{ data }] }));
    const { segments, rest } = readSegments(await bytesOf(jpegBlob(blob, await parse(blob))));
    assert.deepEqual(segments.map(s => s.marker), [0xe1, 0xe2]);
    assert.equal(segments[1].body.toString('latin1', 0, 12), 'ICC_PROFILE\0');
    const icc = segments[1].body.subarray(14);
    assert.equal(icc.readUInt32BE(0), icc.length);
    assert.equal(icc.toString('latin1', 36, 40), 'acsp');
    const count = icc.readUInt32BE(128), ids = [];
    for (let i = 0; i < count; i++) {
      const p = 132 + i * 12;
      const offset = icc.readUInt32BE(p + 4), size = icc.readUInt32BE(p + 8);
      ids.push(icc.toString('latin1', p, p + 4));
      assert.equal(offset % 4, 0);
      assert.ok(offset >= 132 + count * 12 && offset + size <= icc.length);
    }
    assert.deepEqual(ids, ['desc', 'cprt', 'wtpt', 'rXYZ', 'gXYZ', 'bXYZ', 'rTRC', 'gTRC', 'bTRC']);
    assert.deepEqual(rest, data.subarray(2));
  });
  test('the preview can be asked for; without any source it says so', async () => {
    const preview = jpeg(222, 0x36);
    const blob = blobOf(cr3({ images: [{ data: jpeg(300), kind: 'CMP1' }], preview }));
    const info = await parse(blob);
    assert.deepEqual(readSegments(await bytesOf(jpegBlob(blob, info, info.preview))).rest, preview.subarray(2));
    assert.throws(() => jpegBlob(blob, info), /no JPEG/);
  });
  test('isCr3 goes by the name', () => {
    for (const name of ['a.cr3', 'IMG_1.CR3', 'x.y.Cr3']) assert.equal(isCr3({ name }), true, name);
    for (const f of [{ name: 'a.cr2' }, { name: 'cr3' }, { name: 'a.cr3.jpg' }, {}, null]) assert.equal(isCr3(f), false);
  });
});

/** A Blob stand-in that records what is asked of it. */
function watched(bytes) {
  const blob = blobOf(bytes);
  const reads = [];
  return { reads, size: blob.size, slice(a, b) { reads.push([a, b]); return blob.slice(a, b); } };
}
/** parse() must end with a result inside the file or with one of our own messages, after few, small reads. */
async function survives(bytes, label) {
  const blob = watched(bytes);
  let info;
  try { info = await parse(blob); } catch (e) {
    assert.ok(NOT_CR3.test(e.message) || DAMAGED.test(e.message), `${label}: ${e.stack}`);
  }
  assert.ok(blob.reads.length <= 32 + 1 + 64 + 2, `${label}: ${blob.reads.length} reads`);
  for (const [a, b] of blob.reads) assert.ok(Number.isSafeInteger(a) && a >= 0 && a <= blob.size && b >= a, `${label}: slice ${a}..${b}`);
  for (const s of info ? [info.jpeg, info.preview] : []) {
    if (s) assert.ok(s.offset >= 0 && s.size >= 4 && s.offset + s.size <= blob.size, `${label}: source out of range`);
  }
  if (info) assert.ok(info.orientation >= 1 && info.orientation <= 8, label);
  return info;
}

describe('hostile files', () => {
  test('not a CR3', async () => {
    for (const bytes of [zeros(0), zeros(5), zeros(5000), jpeg(400), cr3({ brand: 'isom' }), cr3({ brand: 'heic' }), box('ftyp')]) {
      await assert.rejects(parse(blobOf(bytes)), NOT_CR3);
    }
  });
  test('image bytes are not read: the reads stay small on a large file', async () => {
    const blob = watched(cr3({ images: [{ data: jpeg(3_000_000) }], preview: jpeg(100_000) }));
    const info = await parse(blob);
    assert.ok(info.jpeg && info.preview);
    assert.ok(blob.reads.reduce((n, [a, b]) => n + b - a, 0) < 5000);
  });
  test('cut off at every length', async () => {
    const file = cr3({ preview: jpeg(60), images: [{ data: jpeg(80) }] });
    for (let n = 0; n < file.length; n++) await survives(file.subarray(0, n), `cut at ${n}`);
    await assert.rejects(parse(blobOf(file.subarray(0, 200))), DAMAGED);
  });
  test('impossible box sizes', async () => {
    const file = cr3({ preview: jpeg(60) });
    for (const type of ['ftyp', 'moov', 'uuid', 'trak', 'mdia', 'minf', 'stbl', 'stsd', 'stsz', 'co64', 'CRAW', 'JPEG', 'CMT1', 'PRVW', 'mdat']) {
      for (const size of [0, 1, 7, 8, 9, 0x7fffffff, 0xffffffff]) {
        const bad = Buffer.from(file);
        bad.writeUInt32BE(size, bad.indexOf(type) - 4);
        await survives(bad, `${type} size ${size}`);
      }
    }
  });
  test('a box reaching past its parent ends the list; what came before it still counts', async () => {
    const file = cr3();
    const moov = file.indexOf('moov') - 4, end = moov + file.readUInt32BE(moov);
    const bad = cat(file.subarray(0, end), u32(500), 'free', file.subarray(end));
    bad.writeUInt32BE(end - moov + 8, moov);                             // moov grows by the broken child
    bad.writeBigUInt64BE(BigInt(file.length - 500 + 8), bad.indexOf('co64') + 12);
    assert.equal((await survives(bad, 'child past parent')).jpeg.size, 500);
  });
  test('a 64-bit size or offset beyond what a number can hold', async () => {
    const huge = cat(box('ftyp', 'crx ', u32(1)), u32(1), 'moov', Buffer.alloc(8, 0xff), zeros(100));
    await assert.rejects(parse(blobOf(huge)), DAMAGED);
    const file = cr3();
    file.fill(0xff, file.indexOf('co64') + 12, file.indexOf('co64') + 20);
    assert.equal((await survives(file, 'offset')).jpeg, null);
  });
  test('a JPEG that starts or ends past the end of the file', async () => {
    const length = cr3().length;
    for (const co64 of [true, false]) {
      for (const offset of [length, length - 3, 0xfffffff0]) {
        assert.equal((await survives(cr3({ images: [{ data: jpeg(500), offset, co64 }] }), `offset ${offset}`)).jpeg, null);
      }
      for (const size of [1, 3, 501, 0xffffffff]) {
        assert.equal((await survives(cr3({ images: [{ data: jpeg(500), size, co64 }] }), `size ${size}`)).jpeg, null);
      }
      assert.equal((await survives(cr3({ images: [{ data: jpeg(500), count: 0, size: 500 }] }), 'count 0')).jpeg, null);
    }
    // Size 0 announces a table of sizes, and there is none in the box.
    await assert.rejects(parsed({ images: [{ data: jpeg(500), size: 0 }] }), DAMAGED);
  });
  test('ten thousand tiny boxes, at the top, in moov and in the Canon box', async () => {
    const swarm = Buffer.concat(Array.from({ length: 10_000 }, () => box('free')));
    await assert.rejects(parse(blobOf(cr3({ before: [swarm] }))), DAMAGED);
    const ftyp = box('ftyp', 'crx ', u32(1));
    for (const moov of [box('moov', swarm), box('moov', uuid(CANON, swarm)), box('moov', ...Array.from({ length: 10_000 }, () => trak({ size: 9, offset: 0 })))]) {
      const info = await survives(cat(ftyp, moov, box('mdat')), 'swarm');
      assert.equal(info.jpeg, null);
    }
  });
  test('a moov that is too large to be real is not read', async () => {
    const blob = watched(cat(box('ftyp', 'crx ', u32(1)), box('moov', zeros(8 * 1024 * 1024 + 1))));
    await assert.rejects(parse(blob), DAMAGED);
    assert.ok(blob.reads.every(([a, b]) => b - a <= 32));
  });
  test('random byte changes in the headers', async () => {
    let seed = 12345;
    const random = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor(seed / 4294967296 * n); };
    const file = cr3({ preview: jpeg(60), images: [{ data: jpeg(80) }, { data: jpeg(90), w: 100, table: true, co64: false }] });
    for (let round = 0; round < 3000; round++) {
      const bad = Buffer.from(file);
      for (let k = 1 + random(6); k > 0; k--) bad[random(bad.length)] = [0, 1, 7, 0xff, random(256)][random(5)];
      await survives(bad, `round ${round}`);
    }
  });
});
