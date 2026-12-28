/* ---------- Canon CR3: find the camera's own JPEG -------------------------------
   Global OTCr3 (page and worker), module.exports in node. No DOM.

     const info = await OTCr3.parse(file);        // rejects: not a CR3 / damaged
     if (info.jpeg) img.src = URL.createObjectURL(OTCr3.jpegBlob(file, info));

   A CR3 is an ISO-BMFF file ("boxes": 32-bit length, 4-letter type, payload):
     ftyp   brand "crx "
     moov   uuid(CANON)  CMT1 = TIFF block with Orientation, CMT2 = EXIF with ColorSpace
            trak ...     one per image; a CRAW sample entry holds a JPEG, HEVC or raw image
     uuid(PREVIEW)       PRVW = a JPEG of about 1620 x 1080
     mdat   the image data itself
   Nothing here decodes raw sensor data. The full-size JPEG is the picture the camera
   rendered when the photo was taken.

   The stored JPEG carries no EXIF and no colour profile: orientation and colour space
   exist only in the CR3 metadata. jpegBlob() puts both back, so the browser rotates the
   photo and converts its colours wherever the blob is shown.

   Only headers are read into memory. Image bytes are referenced through Blob.slice, so
   a 100 MB file costs a few KB here. Every length in the file is treated as hostile:
   it is checked against its parent before it is used. */
(function (root) {
  'use strict';

  const CANON_UUID = '85c0b687820f11e08111f4ce462b6a48';
  const PREVIEW_UUID = 'eaf42b5e1c984b88b9fbb7dc406e4d16';

  // Real files have about 6 top-level boxes and 10 children at most in any box we open.
  // The caps bound the work a file made of thousands of 8-byte boxes can cause.
  const MAX_TOP_BOXES = 32;
  const MAX_CHILD_BOXES = 64;
  // moov is the only box read whole. Real ones are under 90 KB.
  const MAX_MOOV_BYTES = 8 * 1024 * 1024;

  const JPEG_SOI = 0xffd8;
  const COLOR_SPACE_SRGB = 1;
  const COLOR_SPACE_UNCALIBRATED = 65535;   // what Canon writes for Adobe RGB

  const NOT_CR3 = 'This is not a Canon CR3 file.';
  const DAMAGED = 'This CR3 file is damaged or incomplete.';

  /* ---- reading ---- */

  const readView = async (blob, start, length) =>
    new DataView(await blob.slice(start, start + length).arrayBuffer());

  const fourCC = (view, pos) => String.fromCharCode(
    view.getUint8(pos), view.getUint8(pos + 1), view.getUint8(pos + 2), view.getUint8(pos + 3));

  function hex(view, pos, length) {
    let s = '';
    for (let i = 0; i < length; i++) s += view.getUint8(pos + i).toString(16).padStart(2, '0');
    return s;
  }

  /** Box header at `pos`. `room` = bytes left in the parent. null when the box does not fit in it. */
  function boxHeader(view, pos, room) {
    let size = view.getUint32(pos), header = 8;
    if (size === 1) {                       // 1 = the real size is a 64-bit field after the type
      if (room < 16) return null;
      size = Number(view.getBigUint64(pos + 8));
      header = 16;
    } else if (size === 0) {                // 0 = up to the end of the parent
      size = room;
    }
    // A size below its own header would never advance the walk.
    if (size < header || size > room) return null;
    return { type: fourCC(view, pos + 4), size, header };
  }

  /** Children between two positions, each with a DataView of its payload only, so that a
      wrong offset inside a box throws RangeError instead of reading its neighbour. */
  function children(view, from = 0) {
    const list = [];
    let pos = from;
    while (pos + 8 <= view.byteLength && list.length < MAX_CHILD_BOXES) {
      const box = boxHeader(view, pos, view.byteLength - pos);
      if (!box) break;
      list.push({
        type: box.type,
        data: new DataView(view.buffer, view.byteOffset + pos + box.header, box.size - box.header),
      });
      pos += box.size;
    }
    return list;
  }

  const child = (view, type) => {
    const box = view && children(view).find(b => b.type === type);
    return box ? box.data : null;
  };

  /** One SHORT value from the first directory of a TIFF block; null when absent or unreadable.
      A broken metadata block must not cost the user the photo, so this never throws. */
  function tiffShort(view, tagId) {
    try {
      const little = view.getUint16(0) === 0x4949;
      const ifd = view.getUint32(4, little);
      const count = view.getUint16(ifd, little);
      for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;     // runs off the view (RangeError) if count is a lie
        if (view.getUint16(entry, little) === tagId) return view.getUint16(entry + 8, little);
      }
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
    }
    return null;
  }

  /* ---- CR3 structure ---- */

  async function hasJpegAt(blob, offset, size) {
    if (size < 4 || offset + size > blob.size) return false;
    return (await readView(blob, offset, 2)).getUint16(0) === JPEG_SOI;
  }

  /** What a CRAW track holds: { kinds, jpeg } or null for any other track. */
  function readTrack(trak) {
    const stbl = child(child(child(trak, 'mdia'), 'minf'), 'stbl');
    const stsd = child(stbl, 'stsd'), stsz = child(stbl, 'stsz');
    const co64 = child(stbl, 'co64'), stco = child(stbl, 'stco');
    if (!stsd || !stsz || !(co64 || stco)) return null;

    const entry = children(stsd, 8)[0];
    if (!entry || entry.type !== 'CRAW') return null;
    const kinds = children(entry.data, 82).map(b => b.type);   // 82 = the visual sample entry's own fields
    if (!kinds.includes('JPEG')) return { kinds, jpeg: null };

    // stsz: one size for every sample, or 0 and then a table. Both occur in real files.
    const count = stsz.getUint32(8);
    if (!count) return { kinds, jpeg: null };
    return {
      kinds,
      jpeg: {
        offset: co64 ? Number(co64.getBigUint64(8)) : stco.getUint32(8),
        size: stsz.getUint32(4) || stsz.getUint32(12),
        width: entry.data.getUint16(24),
        height: entry.data.getUint16(26),
        count,                              // above 1 in a burst ("roll") file; this is the first photo
      },
    };
  }

  /** The JPEG in the PRVW box. `box` = position and length of the preview uuid's payload. */
  async function readPreview(blob, box) {
    const head = await readView(blob, box.offset, Math.min(box.size, 64));
    // PRVW sits behind a short version field, so look at the first few aligned positions.
    for (let pos = 0; pos <= 16 && pos + 0x18 <= head.byteLength; pos += 4) {
      if (fourCC(head, pos + 4) !== 'PRVW') continue;
      const size = head.getUint32(pos + 0x14), start = pos + 0x18;
      if (start + size > box.size || !(await hasJpegAt(blob, box.offset + start, size))) return null;
      return {
        offset: box.offset + start, size,
        width: head.getUint16(pos + 0xe), height: head.getUint16(pos + 0x10),
      };
    }
    return null;
  }

  /** Walks the top level up to mdat. Returns moov's payload and where the preview box is. */
  async function readTopLevel(blob) {
    let moov = null, previewBox = null, pos = 0;
    for (let n = 0; n < MAX_TOP_BOXES && pos + 8 <= blob.size; n++) {
      // 32 bytes hold the longest header plus a uuid.
      const view = await readView(blob, pos, 32);
      if (n === 0 && !(view.byteLength >= 12 && fourCC(view, 4) === 'ftyp' && fourCC(view, 8) === 'crx ')) {
        throw new Error(NOT_CR3);
      }
      const box = boxHeader(view, 0, blob.size - pos);
      if (!box || box.type === 'mdat') break;   // metadata always comes before the image data
      const offset = pos + box.header, size = box.size - box.header;
      if (box.type === 'moov') {
        if (size > MAX_MOOV_BYTES) throw new Error(DAMAGED);
        moov = await readView(blob, offset, size);
      } else if (box.type === 'uuid' && size > 16 && hex(view, box.header, 16) === PREVIEW_UUID) {
        previewBox = { offset: offset + 16, size: size - 16 };
      }
      pos += box.size;
    }
    if (pos === 0) throw new Error(NOT_CR3);     // empty or too short to hold one box
    if (!moov) throw new Error(DAMAGED);
    return { moov, previewBox };
  }

  async function parseBoxes(blob) {
    const { moov, previewBox } = await readTopLevel(blob);
    const info = { orientation: 1, colorSpace: COLOR_SPACE_SRGB, jpeg: null, preview: null, hevc: false };

    for (const box of children(moov)) {
      if (box.type === 'uuid' && box.data.byteLength >= 16 && hex(box.data, 0, 16) === CANON_UUID) {
        for (const meta of children(box.data, 16)) {
          if (meta.type === 'CMT1') info.orientation = tiffShort(meta.data, 0x0112) || 1;
          if (meta.type === 'CMT2') info.colorSpace = tiffShort(meta.data, 0xa001) || COLOR_SPACE_SRGB;
        }
      } else if (box.type === 'trak') {
        const track = readTrack(box.data);
        if (!track) continue;
        if (track.kinds.includes('HEVC')) info.hevc = true;
        const j = track.jpeg;
        const larger = j && (!info.jpeg || j.width * j.height > info.jpeg.width * info.jpeg.height);
        if (larger && await hasJpegAt(blob, j.offset, j.size)) info.jpeg = j;
      }
    }
    if (previewBox) info.preview = await readPreview(blob, previewBox);
    if (info.orientation > 8) info.orientation = 1;
    return info;
  }

  /**
   * @param {Blob} blob
   * @returns {Promise<{orientation:number, colorSpace:number, hevc:boolean,
   *   jpeg:{offset,size,width,height,count}|null, preview:{offset,size,width,height}|null}>}
   *   width and height are as stored, before orientation is applied. jpeg null with hevc true
   *   means the photo was shot in HDR mode, which stores no full-size JPEG.
   */
  async function parse(blob) {
    try {
      return await parseBoxes(blob);
    } catch (e) {
      // DataView throws RangeError when a box is shorter than the fields it must hold.
      throw e instanceof RangeError ? new Error(DAMAGED) : e;
    }
  }

  /* ---- blocks added in front of the JPEG ---- */

  const ascii = s => Array.from(s, c => c.charCodeAt(0));
  const u16 = n => [n >>> 8 & 255, n & 255];
  const u32 = n => [n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255, n & 255];

  /** APP1 with a big-endian TIFF block holding Orientation and nothing else. */
  function exifSegment(orientation) {
    const tiff = [
      ...ascii('MM'), ...u16(42), ...u32(8),                              // header, directory at 8
      ...u16(1),                                                          // one entry
      ...u16(0x0112), ...u16(3), ...u32(1), ...u16(orientation), 0, 0,    // Orientation, SHORT, 1 value
      ...u32(0),                                                          // no next directory
    ];
    const body = [...ascii('Exif'), 0, 0, ...tiff];
    return Uint8Array.from([0xff, 0xe1, ...u16(body.length + 2), ...body]);
  }

  /** A minimal ICC v2 matrix profile with the Adobe RGB (1998) primaries and gamma 2.2.
      Built in code so that no profile file has to be loaded or licensed. */
  function wideGamutProfile() {
    const s15Fixed16 = x => u32(Math.round(x * 65536));
    const xyz = (...v) => [...ascii('XYZ '), 0, 0, 0, 0, ...v.flatMap(s15Fixed16)];
    const pad4 = a => [...a, ...new Array((4 - a.length % 4) % 4).fill(0)];
    const name = 'RGB g2.2 wide';
    const gamma = pad4([...ascii('curv'), 0, 0, 0, 0, ...u32(1), 0x02, 0x33]);   // u8Fixed8 2.199

    const tags = [
      ['desc', pad4([...ascii('desc'), 0, 0, 0, 0, ...u32(name.length + 1), ...ascii(name), 0,
        ...u32(0), ...u32(0), 0, 0, 0, ...new Array(67).fill(0)])],      // empty Unicode and Mac names
      ['cprt', pad4([...ascii('text'), 0, 0, 0, 0, ...ascii('CC0'), 0])],
      ['wtpt', xyz(0.95045, 1, 1.08905)],
      ['rXYZ', xyz(0.60974, 0.31111, 0.01947)],                          // primaries adapted to D50
      ['gXYZ', xyz(0.20528, 0.62567, 0.06087)],
      ['bXYZ', xyz(0.14919, 0.06322, 0.74457)],
      ['rTRC', gamma], ['gTRC', gamma], ['bTRC', gamma],
    ];

    const directory = u32(tags.length), body = [];
    let offset = 128 + 4 + 12 * tags.length;
    for (const [id, data] of tags) {
      directory.push(...ascii(id), ...u32(offset), ...u32(data.length));
      body.push(...data);
      offset += data.length;
    }

    const header = new Uint8Array(128);
    header.set(u32(offset), 0);                                          // total size
    header.set([2, 0x10, 0, 0], 8);                                      // version 2.1
    header.set(ascii('mntrRGB XYZ '), 12);
    header.set([...u16(2000), ...u16(1), ...u16(1)], 24);                // creation date (required field)
    header.set(ascii('acsp'), 36);
    header.set([...s15Fixed16(0.9642), ...s15Fixed16(1), ...s15Fixed16(0.8249)], 68);   // D50
    return [...header, ...directory, ...body];
  }

  function iccSegment() {
    const body = [...ascii('ICC_PROFILE'), 0, 1, 1, ...wideGamutProfile()];   // part 1 of 1
    return Uint8Array.from([0xff, 0xe2, ...u16(body.length + 2), ...body]);
  }

  /**
   * The JPEG as a file of its own: SOI + orientation + colour profile (Adobe RGB only) +
   * the rest of the camera's JPEG, unchanged and not read into memory.
   * @param {Blob} blob    the CR3
   * @param {object} info  from parse()
   * @param {{offset:number,size:number}} [source]  info.jpeg by default; pass info.preview for the small one
   */
  function jpegBlob(blob, info, source = info.jpeg) {
    if (!source) throw new Error('This CR3 file has no JPEG inside.');
    const parts = [Uint8Array.of(0xff, 0xd8), exifSegment(info.orientation)];
    if (info.colorSpace === COLOR_SPACE_UNCALIBRATED) parts.push(iccSegment());
    parts.push(blob.slice(source.offset + 2, source.offset + source.size));
    return new Blob(parts, { type: 'image/jpeg' });
  }

  /** By name only: browsers give CR3 files an empty MIME type. */
  const isCr3 = file => /\.cr3$/i.test((file && file.name) || '');

  const api = Object.freeze({ parse, jpegBlob, isCr3 });
  root.OTCr3 = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
