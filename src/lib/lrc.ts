export type LrcMetadata = {
  title?: string;
  artist?: string;
  album?: string;
};

export type LrcLine = {
  timeMs: number;
  text: string;
};

export type ParsedLrc = {
  metadata: LrcMetadata;
  offsetMs: number;
  lines: LrcLine[];
};

const timestampPattern = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const metadataPattern = /^\[(ti|ar|al|offset):([^\]]*)\]$/i;

export function parseLrc(text: string): ParsedLrc {
  const metadata: LrcMetadata = {};
  let offsetMs = 0;
  const timedLines: Array<LrcLine & { order: number }> = [];
  let order = 0;

  for (const rawLine of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const metadataMatch = metadataPattern.exec(line);
    if (metadataMatch) {
      const key = metadataMatch[1].toLocaleLowerCase();
      const value = metadataMatch[2].trim();
      if (key === "ti") metadata.title = value;
      if (key === "ar") metadata.artist = value;
      if (key === "al") metadata.album = value;
      if (key === "offset") {
        const parsed = Number.parseInt(value, 10);
        offsetMs = Number.isFinite(parsed) ? parsed : 0;
      }
      continue;
    }

    const timestamps: number[] = [];
    timestampPattern.lastIndex = 0;
    let match = timestampPattern.exec(rawLine);
    while (match) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fraction = match[3] ?? "0";
      const milliseconds =
        fraction.length === 1
          ? Number(fraction) * 100
          : fraction.length === 2
            ? Number(fraction) * 10
            : Number(fraction.slice(0, 3));
      timestamps.push((minutes * 60 + seconds) * 1000 + milliseconds);
      match = timestampPattern.exec(rawLine);
    }
    if (timestamps.length === 0) continue;
    const lyricText = rawLine.replace(timestampPattern, "").trim();
    timestamps.forEach((timeMs) => timedLines.push({ timeMs, text: lyricText, order: order++ }));
  }

  timedLines.sort((a, b) => a.timeMs - b.timeMs || a.order - b.order);
  return {
    metadata,
    offsetMs,
    lines: timedLines.map(({ timeMs, text: lineText }) => ({
      timeMs: Math.max(0, timeMs + offsetMs),
      text: lineText,
    })),
  };
}
