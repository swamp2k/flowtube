import { describe, expect, it } from 'vitest';
import {
  PTS_MODULO,
  SEGMENT_GAP_TICKS,
  TS_PACKET_SIZE,
  TS_SYNC_BYTE,
  TsContinuityNormalizer,
  readPcrBase,
  readPts33,
  writePcrBase,
  writePts33,
} from '../src/services/tsNormalizer.js';
import { buildBumperFfmpegArgs, buildFfmpegArgs } from '../src/services/streamer.js';
import {
  detectControllerFamily,
  formatControllerName,
  getControllerLabels,
} from '../web/src/hooks/useGamepad.js';

/**
 * Helper to construct a valid 188-byte MPEG-TS packet with optional PCR and PES PTS/DTS.
 */
function makeTsPacket(opts: {
  pid: number;
  cc: number;
  pcrBase?: number;
  streamId?: number;
  pts?: number;
  dts?: number;
  discontinuity?: boolean;
}): Buffer {
  const pkt = Buffer.alloc(TS_PACKET_SIZE, 0xff);
  const hasPcr = opts.pcrBase !== undefined;
  const hasPes = opts.streamId !== undefined;
  const afc = hasPcr && hasPes ? 3 : hasPcr ? 2 : 1;

  pkt[0] = TS_SYNC_BYTE;
  pkt[1] = (hasPes ? 0x40 : 0x00) | ((opts.pid >>> 8) & 0x1f);
  pkt[2] = opts.pid & 0xff;
  pkt[3] = (afc << 4) | (opts.cc & 0x0f);

  let payloadOffset = 4;
  if (hasPcr) {
    const afLen = 7; // flags (1) + PCR (6)
    pkt[4] = afLen;
    pkt[5] = 0x10 | (opts.discontinuity ? 0x80 : 0x00); // PCR_flag
    pkt[10] = 0x7e; // reserved + ext high bit
    pkt[11] = 0x00;
    writePcrBase(pkt, 6, opts.pcrBase!);
    payloadOffset = 5 + afLen;
  }

  if (hasPes) {
    pkt[payloadOffset] = 0x00;
    pkt[payloadOffset + 1] = 0x00;
    pkt[payloadOffset + 2] = 0x01;
    pkt[payloadOffset + 3] = opts.streamId!;
    pkt[payloadOffset + 4] = 0x00;
    pkt[payloadOffset + 5] = 0x00;
    pkt[payloadOffset + 6] = 0x80; // marker bits

    const hasPts = opts.pts !== undefined;
    const hasDts = opts.dts !== undefined;
    const ptsDtsFlags = hasPts && hasDts ? 3 : hasPts ? 2 : 0;
    pkt[payloadOffset + 7] = ptsDtsFlags << 6;
    pkt[payloadOffset + 8] = hasPts && hasDts ? 10 : hasPts ? 5 : 0;

    if (hasPts && hasDts) {
      pkt[payloadOffset + 9] = 0x30;
      writePts33(pkt, payloadOffset + 9, opts.pts!);
      pkt[payloadOffset + 14] = 0x10;
      writePts33(pkt, payloadOffset + 14, opts.dts!);
    } else if (hasPts) {
      pkt[payloadOffset + 9] = 0x20;
      writePts33(pkt, payloadOffset + 9, opts.pts!);
    }
  }

  return pkt;
}

describe('MPEG-TS Continuity & Monotonic Timestamp Normalizer', () => {
  it('round-trips 33-bit PCR and PTS/DTS values across edge cases', () => {
    const samples = [0, 1, 3000, 90_000, 10_836_000, 4_294_967_295, PTS_MODULO - 1];
    for (const ts of samples) {
      const pcrBuf = Buffer.alloc(6, 0);
      pcrBuf[4] = 0x7e;
      writePcrBase(pcrBuf, 0, ts);
      expect(readPcrBase(pcrBuf, 0)).toBe(ts);
      expect(pcrBuf[4] & 0x7f).toBe(0x7e); // preserved reserved/ext bits

      const ptsBuf = Buffer.alloc(5, 0);
      ptsBuf[0] = 0x20;
      writePts33(ptsBuf, 0, ts);
      expect(readPts33(ptsBuf, 0)).toBe(ts);
      expect(ptsBuf[0] & 0xf0).toBe(0x20); // preserved prefix nibble
      expect(ptsBuf[0] & 0x01).toBe(1);
      expect(ptsBuf[2] & 0x01).toBe(1);
      expect(ptsBuf[4] & 0x01).toBe(1);
    }
  });

  it('keeps PCR, video PTS/DTS, audio PTS, and continuity counters strictly monotonic across Video -> Bumper -> Video', () => {
    const norm = new TsContinuityNormalizer();

    // Segment 1 (Video 1): runs from 0s to 120s
    norm.beginSegment();
    const seg1 = Buffer.concat([
      makeTsPacket({ pid: 0x100, cc: 0, pcrBase: 0, streamId: 0xe0, pts: 6000, dts: 0 }),
      makeTsPacket({ pid: 0x101, cc: 0, streamId: 0xc0, pts: 0 }),
      makeTsPacket({ pid: 0x100, cc: 1, pcrBase: 10_800_000, streamId: 0xe0, pts: 10_806_000, dts: 10_800_000 }),
      makeTsPacket({ pid: 0x101, cc: 1, streamId: 0xc0, pts: 10_803_000 }),
    ]);
    const out1 = norm.push(seg1);
    expect(out1.length).toBe(4 * TS_PACKET_SIZE);
    // Segment 1 timestamps remain untouched
    expect(readPcrBase(out1.subarray(2 * TS_PACKET_SIZE), 6)).toBe(10_800_000);
    expect(readPts33(out1.subarray(2 * TS_PACKET_SIZE), 12 + 9)).toBe(10_806_000);
    expect(norm.currentMaxTimestamp).toBe(10_806_000);

    // Segment 2 (5s Bumper): fresh ffmpeg starts back at 0s and CC=0!
    norm.beginSegment();
    const seg2 = Buffer.concat([
      makeTsPacket({ pid: 0x100, cc: 0, pcrBase: 0, streamId: 0xe0, pts: 3000, dts: 0, discontinuity: true }),
      makeTsPacket({ pid: 0x101, cc: 0, streamId: 0xc0, pts: 0 }),
      makeTsPacket({ pid: 0x100, cc: 1, pcrBase: 450_000, streamId: 0xe0, pts: 453_000, dts: 450_000 }),
    ]);
    const out2 = norm.push(seg2);
    expect(out2.length).toBe(3 * TS_PACKET_SIZE);

    const bPkt0 = out2.subarray(0, TS_PACKET_SIZE);
    const bPkt1 = out2.subarray(TS_PACKET_SIZE, 2 * TS_PACKET_SIZE);
    const bPkt2 = out2.subarray(2 * TS_PACKET_SIZE, 3 * TS_PACKET_SIZE);

    // Continuity counters continue from Segment 1 (1 -> 2 -> 3 for PID 0x100, 1 -> 2 for PID 0x101)
    expect(bPkt0[3] & 0x0f).toBe(2);
    expect(bPkt1[3] & 0x0f).toBe(2);
    expect(bPkt2[3] & 0x0f).toBe(3);

    // Discontinuity indicator bit cleared on subsequent segments
    expect(bPkt0[5] & 0x80).toBe(0);

    // Timestamps shifted monotonically by maxEmittedTs + SEGMENT_GAP_TICKS
    const expectedBase2 = 10_806_000 + SEGMENT_GAP_TICKS;
    expect(readPcrBase(bPkt0, 6)).toBe(expectedBase2);
    expect(readPts33(bPkt0, 12 + 14)).toBe(expectedBase2); // DTS
    expect(readPts33(bPkt0, 12 + 9)).toBe(expectedBase2 + 3000); // PTS preserves exact +3000 CTS offset
    expect(readPts33(bPkt1, 4 + 9)).toBe(expectedBase2); // Audio PTS stays lip-synced with Video DTS
    expect(readPts33(bPkt2, 12 + 9)).toBe(expectedBase2 + 453_000);

    // Segment 3 (Video 2): fresh ffmpeg starts back at 0s and CC=0!
    norm.beginSegment();
    const seg3 = makeTsPacket({ pid: 0x100, cc: 0, pcrBase: 0, streamId: 0xe0, pts: 0 });
    const out3 = norm.push(seg3);
    expect(out3[3] & 0x0f).toBe(4);
    expect(readPcrBase(out3, 6)).toBe(expectedBase2 + 453_000 + SEGMENT_GAP_TICKS);
  });

  it('handles mid-packet Buffer chunk splits and discards truncated trailing bytes on beginSegment()', () => {
    const norm = new TsContinuityNormalizer();
    norm.beginSegment();

    const p1 = makeTsPacket({ pid: 0x100, cc: 0, pcrBase: 90_000, streamId: 0xe0, pts: 90_000 });
    const p2 = makeTsPacket({ pid: 0x100, cc: 1, pcrBase: 180_000, streamId: 0xe0, pts: 180_000 });
    const combined = Buffer.concat([p1, p2, Buffer.from([0x47, 0x01, 0x00, 0x12])]); // 4-byte truncated tail

    const outA = norm.push(combined.subarray(0, 100));
    expect(outA.length).toBe(0);
    const outB = norm.push(combined.subarray(100));
    expect(outB.length).toBe(2 * TS_PACKET_SIZE);
    expect(readPcrBase(outB.subarray(TS_PACKET_SIZE), 6)).toBe(180_000);

    // Starting next segment drops the 4-byte truncated tail so alignment stays clean
    norm.beginSegment();
    const p3 = makeTsPacket({ pid: 0x100, cc: 0, pcrBase: 0, streamId: 0xe0, pts: 0 });
    const outC = norm.push(p3);
    expect(outC.length).toBe(TS_PACKET_SIZE);
    expect(outC[0]).toBe(TS_SYNC_BYTE);
    expect(readPcrBase(outC, 6)).toBe(180_000 + SEGMENT_GAP_TICKS);
  });

  it('pins uniform H.264 main profile and MPEG-TS PID base across program and bumper ffmpeg args', () => {
    const progArgs = buildFfmpegArgs({
      slot: {
        id: 1,
        tv_channel_id: 1,
        item_type: 'youtube',
        external_id: 'abc12345678',
        title: 'Show',
        description: null,
        thumbnail_url: null,
        start_time: '2026-12-12T10:00:00.000Z',
        end_time: '2026-12-12T10:10:00.000Z',
        duration_sec: 600,
      },
      seekOffsetSec: 0,
      remainingSec: 600,
      sourceUrls: ['https://cdn.example/v.mp4'],
      hwAccel: 'nvenc',
    });
    const bumperArgs = buildBumperFfmpegArgs({
      channelNumber: 10,
      channelName: 'Tech',
      nextTitle: 'Next Show',
      hwAccel: 'nvenc',
      fontPath: null,
    });

    for (const args of [progArgs, bumperArgs]) {
      expect(args[args.indexOf('-profile:v') + 1]).toBe('main');
      expect(args[args.indexOf('-mpegts_start_pid') + 1]).toBe('0x0100');
    }
  });
});

describe('Web Watch Mode — Gamepad Controller Detection', () => {
  it('identifies Xbox, PlayStation, Nintendo, and generic controllers with appropriate button labels', () => {
    expect(detectControllerFamily('Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)')).toBe('xbox');
    expect(formatControllerName('xbox')).toBe('Xbox Controller');
    expect(getControllerLabels('xbox').guide).toBe('Y');

    expect(detectControllerFamily('DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)')).toBe('playstation');
    expect(formatControllerName('playstation')).toBe('PlayStation Controller');
    expect(getControllerLabels('playstation').confirm).toBe('✕');
    expect(getControllerLabels('playstation').guide).toBe('△');

    expect(detectControllerFamily('Pro Controller (Vendor: 057e Product: 2009)')).toBe('nintendo');
    expect(getControllerLabels('nintendo').prevShoulder).toBe('L');

    expect(detectControllerFamily('USB Generic Gamepad')).toBe('generic');
    expect(formatControllerName('generic')).toBe('Game Controller');
  });
});
