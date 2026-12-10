// Plain-language formatting for token holders.

export const amount = (n: bigint) => n.toLocaleString("en-US");

export const ada = (lovelace: bigint) =>
  `${(Number(lovelace) / 1_000_000).toLocaleString("en-US", { maximumFractionDigits: 6 })} ADA`;

/** Basis points as a percentage: 2000 → "20%", 1250 → "12.5%". */
export const percent = (bps: number) => `${(bps / 100).toLocaleString("en-US")}%`;

/** `part` of `whole` as a percentage, rounded down to 0.01%. */
export const share = (part: bigint, whole: bigint) =>
  percent(whole === 0n ? 0 : Number((part * 10_000n) / whole));

export const date = (ms: number) =>
  new Date(ms).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

/** A duration in the largest whole unit that fits: "180 days", "10 minutes". */
export function duration(ms: number): string {
  const units: [string, number][] = [
    ["day", 86_400_000],
    ["hour", 3_600_000],
    ["minute", 60_000],
    ["second", 1_000],
  ];
  for (const [name, size] of units) {
    if (ms >= size) {
      const n = Math.floor(ms / size);
      return `${n.toLocaleString("en-US")} ${name}${n === 1 ? "" : "s"}`;
    }
  }
  return `${ms} ms`;
}

/** An asset name as text when it is UTF-8, else as hex. */
export function tokenName(hex: string): string {
  const bytes = new Uint8Array(hex.match(/../g)?.map((b) => parseInt(b, 16)) ?? []);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return hex;
  }
}

/** A long hash or address, shortened for reading; the full value goes in a title. */
export const short = (s: string) => (s.length > 24 ? `${s.slice(0, 12)}…${s.slice(-8)}` : s);

/**
 * An ADA amount typed by a person ("1.5", "0.000001") as lovelace, or null
 * when it is not a positive number with at most six decimals.
 */
export function parseAda(text: string): bigint | null {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (match === null) return null;
  const lovelace = BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0"));
  return lovelace > 0n ? lovelace : null;
}

/** A whole number of units typed by a person, or null. */
export function parseUnits(text: string): bigint | null {
  return /^\d+$/.test(text.trim()) ? BigInt(text.trim()) : null;
}
