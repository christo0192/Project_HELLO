/** Synthetic MP4 bytes for the Meet video tests (no real media). */
export const box = (type: string, payload: Buffer): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, payload]);
};
export function mvhd(timescale: number, duration: number): Buffer {
  const p = Buffer.alloc(100);
  p.writeUInt32BE(timescale, 12);
  p.writeUInt32BE(duration, 16);
  return box('mvhd', p);
}
export function tkhd(width: number, height: number): Buffer {
  const p = Buffer.alloc(84);
  p.writeUInt32BE(width << 16, 76);
  p.writeUInt32BE(height << 16, 80);
  return box('tkhd', p);
}
/** A synthetic MP4: ftyp, a big mdat, then moov (as a non-faststart recording has it). */
export function syntheticMp4(mdatBytes: number, opts: { width?: number; height?: number; seconds?: number } = {}): Buffer {
  const moov = box('moov', Buffer.concat([
    mvhd(1000, (opts.seconds ?? 1200) * 1000),
    box('trak', tkhd(0, 0)),
    box('trak', tkhd(opts.width ?? 1280, opts.height ?? 720)),
  ]));
  return Buffer.concat([box('ftyp', Buffer.from('isom0000isomiso2', 'latin1')), box('mdat', Buffer.alloc(mdatBytes, 7)), moov]);
}

