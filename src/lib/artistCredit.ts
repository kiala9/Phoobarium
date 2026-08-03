export type ArtistCreditContributor = {
  artistId: string;
  displayName: string;
};

export type ArtistCredit = {
  raw: string;
  contributors: ArtistCreditContributor[];
  source: "embedded" | "parsed" | "override";
  confidence: "high" | "review";
  matchedRule?: string;
  reviewReason?: string;
};

export type ArtistCreditOptions = {
  aliases?: Record<string, string>;
  protectedNames?: string[];
  overrides?: Record<string, string[]>;
};

const DEFAULT_PROTECTED_NAMES = ["AC/DC"];
const SPLIT_PATTERN = /[\/／、;；]/;
const CANDIDATE_DELIMITER_PATTERN = /[\/／、;；&＆×]|(?:^|\s)(?:feat\.|featuring|ft\.|with)(?:\s|$)/i;

export const ARTIST_CREDIT_PARSER_VERSION = 2;

export function normalizeArtistName(value: string, aliases: Record<string, string> = {}): string {
  const normalized = value.normalize("NFKC").trim().replace(/\s+/g, " ");
  return aliases[normalized] ?? normalized;
}

export function artistIdentityFor(displayName: string): string {
  return `artist:${displayName.normalize("NFKC").trim().toLocaleLowerCase()}`;
}

function contributorFor(displayName: string): ArtistCreditContributor {
  return {
    artistId: artistIdentityFor(displayName),
    displayName,
  };
}

function uniqueContributors(tokens: string[], aliases: Record<string, string>) {
  const seen = new Set<string>();
  const contributors: ArtistCreditContributor[] = [];
  for (const token of tokens) {
    const displayName = normalizeArtistName(token, aliases);
    if (!displayName) continue;
    const artistId = artistIdentityFor(displayName);
    if (seen.has(artistId)) continue;
    seen.add(artistId);
    contributors.push({ artistId, displayName });
  }
  return contributors;
}

export function parseArtistCredit(rawValue: string | null | undefined, options: ArtistCreditOptions = {}): ArtistCredit {
  const raw = rawValue ?? "";
  const aliases = options.aliases ?? {};
  const normalizedRaw = normalizeArtistName(raw, aliases);
  const fallback = contributorFor(normalizedRaw || "Unknown Artist");
  const protectedNames = new Set([...DEFAULT_PROTECTED_NAMES, ...(options.protectedNames ?? [])].map((name) => normalizeArtistName(name, aliases)));
  const override = options.overrides?.[raw] ?? options.overrides?.[normalizedRaw];

  if (override) {
    return {
      raw,
      contributors: uniqueContributors(override, aliases),
      source: "override",
      confidence: "high",
      matchedRule: "explicit-override",
    };
  }

  if (!normalizedRaw) {
    return {
      raw,
      contributors: [fallback],
      source: "embedded",
      confidence: "review",
      reviewReason: "empty-artist-credit",
    };
  }

  if (protectedNames.has(normalizedRaw)) {
    return {
      raw,
      contributors: [contributorFor(normalizedRaw)],
      source: "embedded",
      confidence: "high",
      matchedRule: "protected-name",
    };
  }

  const slashTokens = raw.split(SPLIT_PATTERN).map((token) => token.trim()).filter(Boolean);
  if (slashTokens.length > 1) {
    return {
      raw,
      contributors: uniqueContributors(slashTokens, aliases),
      source: "parsed",
      confidence: "high",
      matchedRule: "slash-separated-contributors",
    };
  }

  if (CANDIDATE_DELIMITER_PATTERN.test(raw)) {
    return {
      raw,
      contributors: [contributorFor(normalizedRaw)],
      source: "embedded",
      confidence: "review",
      reviewReason: "ambiguous-collaboration-delimiter",
    };
  }

  return {
    raw,
    contributors: [contributorFor(normalizedRaw)],
    source: "embedded",
    confidence: "high",
    matchedRule: "single-embedded-credit",
  };
}

export function albumContributorFingerprint(credits: ArtistCredit[]): string {
  const ids = new Set<string>();
  for (const credit of credits) {
    for (const contributor of credit.contributors) ids.add(contributor.artistId);
  }
  return [...ids].sort().join("+") || "artist:unknown";
}

export function albumArtistLabel(credits: ArtistCredit[]): string {
  const contributors = new Map<string, string>();
  for (const credit of credits) {
    for (const contributor of credit.contributors) contributors.set(contributor.artistId, contributor.displayName);
  }
  if (contributors.size === 0) return "Unknown Artist";
  if (contributors.size === 1) return [...contributors.values()][0];
  return "多位艺人";
}
