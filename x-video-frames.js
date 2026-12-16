// Takes single frames out of a video on X's servers without downloading the
// video. X's MP4 files start with an index of where every frame lies, so a
// check needs that index and then a few key frames (pictures stored whole,
// some 6 KB each) instead of megabytes of video. This also keeps the check
// quick on a slow connection, where it would otherwise time out.
(function initXVideoFrames(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TabCloserXVideoFrames = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createXVideoFrames() {
  // Holds the whole index of most clips.
  const FIRST_BYTES = 64 * 1024;
  const MAX_INDEX_BYTES = 8 * 1024 * 1024;
  const MAX_RUN_BYTES = 4 * 1024 * 1024;
  const MAX_SAMPLES = 2000000;

  // This file, or this browser, needs the ordinary way of looking at a video.
  // Anything else that goes wrong (the connection, say) is a plain error.
  class UnsupportedVideo extends Error {}

  // --- The index (ISO base media file format) ---
  const typeAt = (view, at) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));

  function* boxes(view, start, end) {
    let at = start;
    while (at + 8 <= end) {
      let size = view.getUint32(at);
      let header = 8;
      if (size === 1) {
        size = Number(view.getBigUint64(at + 8));
        header = 16;
      } else if (size === 0) size = end - at;
      if (size < header) throw new UnsupportedVideo('damaged index');
      yield { type: typeAt(view, at + 4), start: at + header, end: at + size };
      at += size;
    }
  }

  function find(view, box, ...path) {
    let current = box;
    for (const type of path) {
      let next = null;
      for (const child of current ? boxes(view, current.start, current.end) : []) {
        if (child.type === type) { next = child; break; }
      }
      current = next;
    }
    return current;
  }

  // A table box: its row count, and a reader for column `column` of row `row`.
  function table(view, box, columns) {
    if (!box) return { rows: 0, at: () => 0 };
    const rows = view.getUint32(box.start + 4);
    if (box.start + 8 + rows * columns * 4 > box.end) throw new UnsupportedVideo('damaged index');
    return { rows, at: (row, column = 0) => view.getUint32(box.start + 8 + (row * columns + column) * 4) };
  }

  const hex = value => value.toString(16).padStart(2, '0');

  // H.264 is what X's MP4 files hold; the decoder is set up from its "avcC" box.
  function readFormat(view, stbl) {
    const stsd = find(view, stbl, 'stsd');
    const entry = stsd && boxes(view, stsd.start + 8, stsd.end).next().value;
    if (!entry || !/^avc[13]$/.test(entry.type)) throw new UnsupportedVideo('not H.264');
    const avcC = find(view, { start: entry.start + 78, end: entry.end }, 'avcC');
    if (!avcC) throw new UnsupportedVideo('no decoder setup');
    const description = new Uint8Array(view.buffer.slice(view.byteOffset + avcC.start, view.byteOffset + avcC.end));
    return {
      codec: entry.type + '.' + hex(description[1]) + hex(description[2]) + hex(description[3]),
      codedWidth: view.getUint16(entry.start + 24),
      codedHeight: view.getUint16(entry.start + 26),
      description,
    };
  }

  function readTrack(view, moov) {
    for (const trak of boxes(view, moov.start, moov.end)) {
      if (trak.type !== 'trak') continue;
      const mdia = find(view, trak, 'mdia');
      const hdlr = find(view, mdia, 'hdlr');
      if (!hdlr || typeAt(view, hdlr.start + 8) !== 'vide') continue;
      const mdhd = find(view, mdia, 'mdhd');
      const stbl = find(view, mdia, 'minf', 'stbl');
      const stsz = find(view, stbl, 'stsz');
      if (!mdhd || !stsz) break;
      const timescale = view.getUint32(mdhd.start + (view.getUint8(mdhd.start) === 1 ? 20 : 12));
      const sameSize = view.getUint32(stsz.start + 4);
      const count = view.getUint32(stsz.start + 8);
      if (!timescale || !count || count > MAX_SAMPLES || (!sameSize && stsz.start + 12 + count * 4 > stsz.end)) break;
      const sizeOf = sample => sameSize || view.getUint32(stsz.start + 12 + sample * 4);

      // When each frame is shown: how long the ones before it last, plus its
      // own offset where frames are stored out of order.
      const times = new Float64Array(count);
      const lasting = table(view, find(view, stbl, 'stts'), 2);
      let ticks = 0;
      for (let row = 0, sample = 0; row < lasting.rows; row += 1) {
        for (let left = lasting.at(row); left > 0 && sample < count; left -= 1, sample += 1) {
          times[sample] = ticks;
          ticks += lasting.at(row, 1);
        }
      }
      const shifts = table(view, find(view, stbl, 'ctts'), 2);
      for (let row = 0, sample = 0; row < shifts.rows; row += 1) {
        const shift = shifts.at(row, 1) | 0;
        for (let left = shifts.at(row); left > 0 && sample < count; left -= 1, sample += 1) times[sample] += shift;
      }
      // Storing frames out of order also delays them all by a frame or two.
      const first = times.reduce((earliest, time) => Math.min(earliest, time));
      for (let sample = 0; sample < count; sample += 1) times[sample] = (times[sample] - first) / timescale;

      // Where each frame lies: frames are grouped in chunks, and the chunks'
      // positions are listed.
      const offsets = new Float64Array(count);
      const groups = table(view, find(view, stbl, 'stsc'), 3);
      const wide = find(view, stbl, 'co64');
      const chunks = table(view, wide || find(view, stbl, 'stco'), wide ? 2 : 1);
      const chunkAt = chunk => (wide ? chunks.at(chunk) * 2 ** 32 + chunks.at(chunk, 1) : chunks.at(chunk));
      let placed = 0;
      for (let chunk = 0, group = 0; chunk < chunks.rows && groups.rows && placed < count; chunk += 1) {
        while (group + 1 < groups.rows && groups.at(group + 1) <= chunk + 1) group += 1;
        let at = chunkAt(chunk);
        for (let left = groups.at(group, 1); left > 0 && placed < count; left -= 1, placed += 1) {
          offsets[placed] = at;
          at += sizeOf(placed);
        }
      }
      if (placed < count || !(ticks > 0)) break;

      const stss = find(view, stbl, 'stss');
      const whole = table(view, stss, 1);
      const keys = stss ? Array.from({ length: whole.rows }, (_, row) => whole.at(row) - 1).filter(key => key >= 0 && key < count) : [...times.keys()];
      if (!keys.length) break;
      return { format: readFormat(view, stbl), duration: ticks / timescale, times, offsets, sizeOf, keys };
    }
    throw new UnsupportedVideo('no usable video track');
  }

  // --- Choosing frames ---
  // For each wanted time, the frames to decode: a key frame near it needs no
  // other. Where key frames are far apart (a short clip or GIF may have just
  // one), it is the frame at that very time, and all from the key frame before.
  // `taken` holds the frames already looked at: none is looked at twice, as one
  // look must not back itself up, and a clip of a few frames runs out of them.
  function planFrames(track, wanted, taken = new Set()) {
    const { times, keys } = track;
    const plan = [];
    for (const time of wanted) {
      const nearer = (best, sample) => (!taken.has(sample) &&
        (best < 0 || Math.abs(times[sample] - time) < Math.abs(times[best] - time)) ? sample : best);
      const key = keys.reduce(nearer, -1);
      const to = key >= 0 && Math.abs(times[key] - time) <= track.duration * 0.1
        ? key
        : times.reduce((best, _, sample) => nearer(best, sample), -1);
      if (to < 0) break;
      taken.add(to);
      plan.push({ from: keys.reduce((best, sample) => (sample <= to && sample > best ? sample : best), keys[0]), to });
    }
    return plan;
  }

  // `read(from, to)` resolves to those bytes of the file, as a Uint8Array.
  async function openVideo(read) {
    if (typeof VideoDecoder !== 'function') throw new UnsupportedVideo('no frame decoder');
    let head = await read(0, FIRST_BYTES);
    const viewOf = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let moov = null;
    for (const box of boxes(viewOf(head), 0, head.byteLength)) {
      if (box.type === 'moov') moov = box;
      if (moov || box.type === 'mdat' || box.type === 'moof') break;
    }
    if (!moov || moov.end > MAX_INDEX_BYTES) throw new UnsupportedVideo('no index in front');
    if (moov.end > head.byteLength) {
      const rest = await read(head.byteLength, moov.end);
      const joined = new Uint8Array(head.byteLength + rest.byteLength);
      joined.set(head);
      joined.set(rest, head.byteLength);
      head = joined;
    }
    let track;
    try {
      track = readTrack(viewOf(head), moov);
    } catch (error) {
      // A table that points past the end of the file's own index.
      throw error instanceof RangeError ? new UnsupportedVideo('damaged index') : error;
    }

    async function loadRun({ from, to }) {
      if (from > to) throw new UnsupportedVideo('no key frame in front');
      let start = Infinity;
      let end = 0;
      for (let sample = from; sample <= to; sample += 1) {
        start = Math.min(start, track.offsets[sample]);
        end = Math.max(end, track.offsets[sample] + track.sizeOf(sample));
      }
      if (end - start > MAX_RUN_BYTES) throw new UnsupportedVideo('key frames too far apart');
      const bytes = end <= head.byteLength ? head.subarray(start, end) : await read(start, end);
      const samples = [];
      for (let sample = from; sample <= to; sample += 1) {
        const at = track.offsets[sample] - start;
        const data = bytes.subarray(at, at + track.sizeOf(sample));
        if (data.byteLength !== track.sizeOf(sample)) throw new Error('video ended early');
        samples.push({ type: sample === from ? 'key' : 'delta', timestamp: Math.round(track.times[sample] * 1e6), data });
      }
      return samples;
    }

    const taken = new Set();
    return {
      duration: track.duration,
      // The frames shown at about these times (seconds), as { time, frame },
      // each once. The caller closes them.
      async frames(wanted) {
        const runs = new Map();
        const stamps = new Map();
        for (const { from, to } of planFrames(track, wanted, taken)) {
          runs.set(from, Math.max(runs.get(from) ?? from, to));
          stamps.set(Math.round(track.times[to] * 1e6), track.times[to]);
        }
        const loaded = await Promise.all([...runs].sort(([a], [b]) => a - b).map(([from, to]) => loadRun({ from, to })));
        const found = new Map();
        let failure = null;
        const decoder = new VideoDecoder({
          output(frame) {
            if (stamps.has(frame.timestamp) && !found.has(frame.timestamp)) found.set(frame.timestamp, frame);
            else frame.close();
          },
          error(error) { failure = error; },
        });
        try {
          // The frames are tiny; a graphics card would only add the trip back.
          decoder.configure({ ...track.format, hardwareAcceleration: 'prefer-software' });
          for (const samples of loaded) for (const sample of samples) decoder.decode(new EncodedVideoChunk(sample));
          await decoder.flush();
          if (found.size < stamps.size) throw failure || new Error('frames missing');
        } catch (error) {
          for (const frame of found.values()) frame.close();
          throw new UnsupportedVideo('not decoded: ' + (failure || error)?.message);
        } finally {
          if (decoder.state !== 'closed') decoder.close();
        }
        return [...found].sort(([a], [b]) => a - b).map(([stamp, frame]) => ({ time: stamps.get(stamp), frame }));
      },
    };
  }

  return { UnsupportedVideo, openVideo, planFrames, readTrack };
});
