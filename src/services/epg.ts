import type { DB, ScheduleSlotRow, TvChannelRow } from '../db/index.js';
import { formatXmltvDate } from '../utils/time.js';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function channelTvgId(ch: TvChannelRow): string {
  return `flowtube.${ch.channel_number}`;
}

function resolveChannelLogoUrl(logoUrl: string | null, channelId: number, baseUrl: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const trimmed = logoUrl?.trim() ?? '';
  if (trimmed) {
    if (trimmed.startsWith('/')) {
      return cleanBase ? `${cleanBase}${trimmed}` : trimmed;
    }
    return trimmed;
  }
  return cleanBase ? `${cleanBase}/art/channel/${channelId}.png` : '';
}

/**
 * Generate M3U playlist for Jellyfin / IPTV clients (/playlist.m3u).
 */
export function generateM3u(db: DB, baseUrl: string): string {
  const channels = db
    .prepare('SELECT * FROM tv_channels WHERE enabled = 1 ORDER BY channel_number ASC')
    .all() as TvChannelRow[];

  const lines: string[] = [`#EXTM3U x-tvg-url="${baseUrl}/epg.xml"`];
  for (const ch of channels) {
    const tvgId = channelTvgId(ch);
    const logoUrl = resolveChannelLogoUrl(ch.logo_url, ch.id, baseUrl);
    const logoAttr = logoUrl ? ` tvg-logo="${logoUrl.replace(/"/g, '')}"` : '';
    const safeName = ch.name.replace(/[\r\n,]/g, ' ');
    lines.push(
      `#EXTINF:-1 tvg-id="${tvgId}" tvg-name="${safeName}" tvg-chno="${ch.channel_number}"${logoAttr} group-title="FlowTube",${safeName}`,
    );
    lines.push(`${baseUrl}/stream/${ch.id}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Generate XMLTV 24-hour EPG (/epg.xml).
 * When `baseUrl` is provided, emits auto-generated channel logos and 2:3 show/slate posters.
 */
export function generateXmltv(db: DB, baseUrl?: string): string {
  const normalizedBase = baseUrl ? baseUrl.replace(/\/+$/, '') : '';
  const channels = db
    .prepare('SELECT * FROM tv_channels WHERE enabled = 1 ORDER BY channel_number ASC')
    .all() as TvChannelRow[];

  const slots = db
    .prepare(
      `SELECT s.*, c.channel_number, ys.name AS creator_name
       FROM schedule_slots s
       INNER JOIN tv_channels c ON c.id = s.tv_channel_id
       LEFT JOIN videos v ON s.item_type = 'youtube' AND v.yt_video_id = s.external_id
       LEFT JOIN youtube_sources ys ON ys.id = v.youtube_source_id
       WHERE c.enabled = 1
       ORDER BY c.channel_number ASC, s.start_time ASC`,
    )
    .all() as Array<ScheduleSlotRow & { channel_number: number; creator_name: string | null }>;

  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<tv generator-info-name="FlowTube" generator-info-url="https://github.com/flowtube">',
  ];

  for (const ch of channels) {
    const id = channelTvgId(ch);
    const channelIcon = resolveChannelLogoUrl(ch.logo_url, ch.id, normalizedBase);
    out.push(`  <channel id="${escapeXml(id)}">`);
    out.push(`    <display-name>${escapeXml(ch.name)}</display-name>`);
    out.push(`    <display-name>${ch.channel_number}</display-name>`);
    if (channelIcon) {
      out.push(`    <icon src="${escapeXml(channelIcon)}" />`);
    }
    out.push('  </channel>');
  }

  for (const s of slots) {
    const start = formatXmltvDate(new Date(s.start_time));
    const stop = formatXmltvDate(new Date(s.end_time));
    const chanId = `flowtube.${s.channel_number}`;
    out.push(
      `  <programme start="${start}" stop="${stop}" channel="${escapeXml(chanId)}">`,
    );
    out.push(`    <title lang="en">${escapeXml(s.title)}</title>`);
    if (s.item_type === 'youtube' && s.creator_name && s.creator_name.trim()) {
      out.push(`    <sub-title lang="en">${escapeXml(s.creator_name.trim())}</sub-title>`);
    }
    if (s.description) {
      out.push(`    <desc lang="en">${escapeXml(s.description.slice(0, 1000))}</desc>`);
    }
    let iconUrl = s.thumbnail_url ?? '';
    if (normalizedBase) {
      if (s.item_type === 'youtube') {
        iconUrl = `${normalizedBase}/art/poster/${s.tv_channel_id}/youtube/${encodeURIComponent(s.external_id)}.jpg`;
      } else if (s.item_type === 'youtube_live' && /^[\w-]{11}$/.test(s.external_id)) {
        iconUrl = `${normalizedBase}/art/poster/${s.tv_channel_id}/youtube/${encodeURIComponent(s.external_id)}.jpg`;
      } else if (s.item_type === 'maintenance') {
        const kind = s.external_id === 'off_air' ? 'off_air' : 'maintenance';
        iconUrl = `${normalizedBase}/art/poster/${s.tv_channel_id}/${kind}/slate.jpg`;
      }
    }
    if (iconUrl) {
      out.push(`    <icon src="${escapeXml(iconUrl)}" />`);
    }
    const category =
      s.item_type === 'jellyfin_movie' || s.item_type === 'plex_movie'
        ? 'Movie'
        : s.item_type === 'youtube_live'
          ? 'Live'
          : s.item_type === 'maintenance'
            ? 'Maintenance'
            : 'YouTube';
    out.push(`    <category lang="en">${category}</category>`);
    out.push('  </programme>');
  }

  out.push('</tv>');
  return `${out.join('\n')}\n`;
}

/**
 * HDHomeRun /discover.json for Plex Live TV & DVR discovery.
 */
export function generateHdhrDiscover(baseUrl: string, tunerCount: number) {
  return {
    FriendlyName: 'FlowTube',
    Manufacturer: 'FlowTube',
    ManufacturerURL: 'https://github.com/flowtube',
    ModelNumber: 'HDTC-2US',
    FirmwareName: 'hdhomeruntc_atsc',
    TunerCount: tunerCount,
    FirmwareVersion: '20260101',
    DeviceID: 'F10WTUBE',
    DeviceAuth: 'flowtube',
    BaseURL: baseUrl,
    LineupURL: `${baseUrl}/lineup.json`,
  };
}

/**
 * HDHomeRun /lineup_status.json
 */
export function generateHdhrLineupStatus() {
  return {
    ScanInProgress: 0,
    ScanPossible: 1,
    Source: 'Cable',
    SourceList: ['Cable'],
  };
}

/**
 * HDHomeRun /lineup.json
 */
export function generateHdhrLineup(db: DB, baseUrl: string) {
  const channels = db
    .prepare('SELECT * FROM tv_channels WHERE enabled = 1 ORDER BY channel_number ASC')
    .all() as TvChannelRow[];

  return channels.map((ch) => ({
    GuideNumber: String(ch.channel_number),
    GuideName: ch.name,
    URL: `${baseUrl}/stream/${ch.id}`,
  }));
}

/**
 * HDHomeRun UPnP /device.xml
 */
export function generateHdhrDeviceXml(baseUrl: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <specVersion>
    <major>1</major>
    <minor>0</minor>
  </specVersion>
  <URLBase>${escapeXml(baseUrl)}</URLBase>
  <device>
    <deviceType>urn:schemas-upnp-org:device:MediaServer:1</deviceType>
    <friendlyName>FlowTube</friendlyName>
    <manufacturer>FlowTube</manufacturer>
    <modelName>HDTC-2US</modelName>
    <modelNumber>HDTC-2US</modelNumber>
    <serialNumber>F10WTUBE</serialNumber>
    <UDN>uuid:F10WTUBE-0000-0000-0000-000000000001</UDN>
  </device>
</root>
`;
}
