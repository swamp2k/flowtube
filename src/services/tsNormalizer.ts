export const TS_PACKET_SIZE = 188;
export const TS_SYNC_BYTE = 0x47;
export const PTS_MODULO = 8589934592; // 2^33 (90kHz 33-bit MPEG-TS clock)
export const PTS_HALF = 4294967296; // 2^32
// 100ms cushion (9000 ticks at 90kHz) guarantees both video DTS and audio PTS stay strictly
// monotonic across segment cuts even if audio/video start timestamps are slightly staggered.
export const SEGMENT_GAP_TICKS = 9000;

const NON_OPTIONAL_PES_STREAM_IDS = new Set([
  0xbc, // program_stream_map
  0xbe, // padding_stream
  0xbf, // private_stream_2
  0xf0, // ECM
  0xf1, // EMM
  0xf2, // DSMCC
  0xf8, // ITU-T Rec. H.222.1 type E
  0xff, // program_stream_directory
]);

export function mod33(value: number): number {
  return ((value % PTS_MODULO) + PTS_MODULO) % PTS_MODULO;
}

export function isAhead33(a: number, b: number): boolean {
  const diff = mod33(a - b);
  return diff > 0 && diff < PTS_HALF;
}

export function readPcrBase(pkt: Buffer, offset: number): number {
  return (
    pkt[offset] * 33554432 +
    pkt[offset + 1] * 131072 +
    pkt[offset + 2] * 512 +
    pkt[offset + 3] * 2 +
    ((pkt[offset + 4] & 0x80) >>> 7)
  );
}

export function writePcrBase(pkt: Buffer, offset: number, pcrBase: number): void {
  const v = mod33(Math.floor(pcrBase));
  pkt[offset] = Math.floor(v / 33554432) & 0xff;
  pkt[offset + 1] = Math.floor(v / 131072) & 0xff;
  pkt[offset + 2] = Math.floor(v / 512) & 0xff;
  pkt[offset + 3] = Math.floor(v / 2) & 0xff;
  pkt[offset + 4] = ((v & 1) << 7) | (pkt[offset + 4] & 0x7f);
}

export function readPts33(pkt: Buffer, offset: number): number {
  return (
    (pkt[offset] & 0x0e) * 536870912 +
    pkt[offset + 1] * 4194304 +
    (pkt[offset + 2] & 0xfe) * 16384 +
    pkt[offset + 3] * 128 +
    (pkt[offset + 4] & 0xfe) / 2
  );
}

export function writePts33(pkt: Buffer, offset: number, ts: number): void {
  const v = mod33(Math.floor(ts));
  pkt[offset] = (pkt[offset] & 0xf0) | ((Math.floor(v / 1073741824) & 0x07) << 1) | 0x01;
  pkt[offset + 1] = Math.floor(v / 4194304) & 0xff;
  pkt[offset + 2] = ((Math.floor(v / 32768) & 0x7f) << 1) | 0x01;
  pkt[offset + 3] = Math.floor(v / 128) & 0xff;
  pkt[offset + 4] = ((v & 0x7f) << 1) | 0x01;
}

/**
 * Rewrites concatenated single-program MPEG-TS segments (e.g. Video 1 -> 5s Bumper -> Video 2)
 * into one unbroken, strictly monotonic MPEG-TS broadcast stream:
 *  - Shifts 33-bit PCR/OPCR/PTS/DTS timestamps monotonically across ffmpeg process boundaries
 *    so MSE/mpegts.js never sees backwards timestamp jumps that stall or freeze playback.
 *  - Maintains continuous 4-bit MPEG-TS continuity_counter values per PID across segments.
 *  - Re-aligns on 188-byte TS packet boundaries across arbitrary Node stream chunks.
 */
export class TsContinuityNormalizer {
  private remainder: Buffer = Buffer.alloc(0);
  private ccByPid = new Map<number, number>();
  private hasEmittedTs = false;
  private maxEmittedTs = 0;
  private segmentIndex = 0;
  private segmentDelta: number | null = 0;

  /**
   * Call before spawning each new ffmpeg segment process.
   * Discards any partial trailing TS packet from the previous process and prepares a fresh
   * monotonic timestamp offset locked on the first timestamped packet of the new segment.
   */
  beginSegment(): void {
    this.remainder = Buffer.alloc(0);
    if (this.hasEmittedTs) {
      this.segmentIndex += 1;
      this.segmentDelta = null;
    } else {
      this.segmentDelta = 0;
    }
  }

  get currentMaxTimestamp(): number | null {
    return this.hasEmittedTs ? this.maxEmittedTs : null;
  }

  push(chunk: Buffer): Buffer {
    if (chunk.length === 0) return Buffer.alloc(0);

    const buf =
      this.remainder.length > 0
        ? Buffer.concat([this.remainder, chunk])
        : Buffer.from(chunk);

    // Find 188-byte TS sync byte alignment
    let start = 0;
    while (start < buf.length) {
      if (buf[start] === TS_SYNC_BYTE) {
        if (start + TS_PACKET_SIZE >= buf.length || buf[start + TS_PACKET_SIZE] === TS_SYNC_BYTE) {
          break;
        }
      }
      start += 1;
    }

    const available = buf.length - start;
    if (available < TS_PACKET_SIZE) {
      this.remainder = start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
      return Buffer.alloc(0);
    }

    const packetCount = Math.floor(available / TS_PACKET_SIZE);
    const alignedEnd = start + packetCount * TS_PACKET_SIZE;
    this.remainder = alignedEnd < buf.length ? Buffer.from(buf.subarray(alignedEnd)) : Buffer.alloc(0);

    const out = buf.subarray(start, alignedEnd);
    for (let i = 0; i < packetCount; i++) {
      const pkt = out.subarray(i * TS_PACKET_SIZE, (i + 1) * TS_PACKET_SIZE);
      if (pkt[0] !== TS_SYNC_BYTE) continue;
      this.processPacket(pkt);
    }

    return out;
  }

  private trackEmittedTs(ts: number): void {
    const normalized = mod33(ts);
    if (!this.hasEmittedTs || isAhead33(normalized, this.maxEmittedTs)) {
      this.maxEmittedTs = normalized;
      this.hasEmittedTs = true;
    }
  }

  private lockDeltaIfNeeded(anchorRawTs: number): number {
    if (this.segmentDelta === null) {
      this.segmentDelta = mod33(this.maxEmittedTs + SEGMENT_GAP_TICKS - anchorRawTs);
    }
    return this.segmentDelta;
  }

  private processPacket(pkt: Buffer): void {
    const pid = ((pkt[1] & 0x1f) << 8) | pkt[2];
    if (pid === 0x1fff) return; // null stuffing packet

    const pusi = (pkt[1] & 0x40) !== 0;
    const afc = (pkt[3] >>> 4) & 0x03;
    const hasAdapt = afc === 2 || afc === 3;
    const hasPayload = afc === 1 || afc === 3;

    // 1. Rewrite 4-bit continuity_counter per PID across segments
    const prevCc = this.ccByPid.get(pid);
    if (hasPayload) {
      const nextCc = prevCc === undefined ? pkt[3] & 0x0f : (prevCc + 1) & 0x0f;
      this.ccByPid.set(pid, nextCc);
      pkt[3] = (pkt[3] & 0xf0) | nextCc;
    } else if (afc === 2 && prevCc !== undefined) {
      pkt[3] = (pkt[3] & 0xf0) | prevCc;
    }

    // 2. Locate PCR / OPCR in adaptation field
    let payloadOffset = 4;
    let pcrOffset = -1;
    let opcrOffset = -1;

    if (hasAdapt) {
      const afLen = pkt[4];
      payloadOffset = 5 + afLen;
      if (afLen > 0 && payloadOffset <= TS_PACKET_SIZE) {
        // Clear discontinuity_indicator so players treat the stream as continuous
        if (this.segmentIndex > 0 && (pkt[5] & 0x80) !== 0) {
          pkt[5] &= 0x7f;
        }
        const afFlags = pkt[5];
        let cursor = 6;
        if ((afFlags & 0x10) !== 0 && cursor + 6 <= payloadOffset) {
          pcrOffset = cursor;
          cursor += 6;
        }
        if ((afFlags & 0x08) !== 0 && cursor + 6 <= payloadOffset) {
          opcrOffset = cursor;
          cursor += 6;
        }
      }
    }

    // 3. Locate PES PTS / DTS
    let ptsOffset = -1;
    let dtsOffset = -1;
    if (hasPayload && pusi && pid !== 0x0000 && payloadOffset + 9 <= TS_PACKET_SIZE) {
      if (
        pkt[payloadOffset] === 0x00 &&
        pkt[payloadOffset + 1] === 0x00 &&
        pkt[payloadOffset + 2] === 0x01
      ) {
        const streamId = pkt[payloadOffset + 3];
        if (!NON_OPTIONAL_PES_STREAM_IDS.has(streamId) && (pkt[payloadOffset + 6] & 0xc0) === 0x80) {
          const ptsDtsFlags = (pkt[payloadOffset + 7] >>> 6) & 0x03;
          if (ptsDtsFlags === 2 && payloadOffset + 14 <= TS_PACKET_SIZE) {
            ptsOffset = payloadOffset + 9;
          } else if (ptsDtsFlags === 3 && payloadOffset + 19 <= TS_PACKET_SIZE) {
            ptsOffset = payloadOffset + 9;
            dtsOffset = payloadOffset + 14;
          }
        }
      }
    }

    if (pcrOffset < 0 && opcrOffset < 0 && ptsOffset < 0 && dtsOffset < 0) {
      return;
    }

    // 4. Lock monotonic segment delta using the earliest timestamp present in this packet
    const rawPcr = pcrOffset >= 0 ? readPcrBase(pkt, pcrOffset) : null;
    const rawPts = ptsOffset >= 0 ? readPts33(pkt, ptsOffset) : null;
    const rawDts = dtsOffset >= 0 ? readPts33(pkt, dtsOffset) : null;

    let anchorTs: number | null = rawDts ?? rawPts ?? rawPcr;
    if (rawPcr !== null && anchorTs !== null && isAhead33(anchorTs, rawPcr)) {
      anchorTs = rawPcr;
    }

    const delta = anchorTs !== null ? this.lockDeltaIfNeeded(anchorTs) : (this.segmentDelta ?? 0);

    // 5. Rewrite timestamps in place & advance maxEmittedTs
    if (pcrOffset >= 0 && rawPcr !== null) {
      const shifted = mod33(rawPcr + delta);
      if (delta !== 0) writePcrBase(pkt, pcrOffset, shifted);
      this.trackEmittedTs(shifted);
    }
    if (opcrOffset >= 0) {
      const rawOpcr = readPcrBase(pkt, opcrOffset);
      if (delta !== 0) writePcrBase(pkt, opcrOffset, mod33(rawOpcr + delta));
    }
    if (ptsOffset >= 0 && rawPts !== null) {
      const shifted = mod33(rawPts + delta);
      if (delta !== 0) writePts33(pkt, ptsOffset, shifted);
      this.trackEmittedTs(shifted);
    }
    if (dtsOffset >= 0 && rawDts !== null) {
      const shifted = mod33(rawDts + delta);
      if (delta !== 0) writePts33(pkt, dtsOffset, shifted);
      this.trackEmittedTs(shifted);
    }
  }
}
