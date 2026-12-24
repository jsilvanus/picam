/**
 * Whether a camera's picture may be on air, read from pigateway's ATEM state (GET /api/v1/atem).
 * picam never opens its own ATEM connection; pigateway owns it.
 *
 * "off-air"  : every check below passes, so the camera cannot be seen on the program output.
 * "on-air"   : the camera is the program, or a transition, fade, key or picture-in-picture may carry it.
 * "unknown"  : the state cannot be read, is stale, lacks the detail picam needs, or is not conclusive.
 *               Callers treat "unknown" as on air.
 *
 * Fail-safe rules, in order:
 *  1. Not connected, no program input, or no onAirDetail from pigateway: unknown.
 *  2. A running transition or fade: on air.
 *  3. A downstream keyer on air or in transition: on air (as before).
 *  4. Program is not a plain source (SuperSource, media player, or unknown): unknown when the source is unknown,
 *     on air when it is SuperSource or a media player (both can show any input).
 *  5. Program is the camera: on air.
 *  6. Picture-in-picture on: on air. Not known: unknown.
 *  7. Upstream keyers not known: unknown. An upstream keyer on air or in transition is on air when it is a DVE,
 *     when its fill source is unknown, or when its fill source is the camera.
 *  8. Otherwise off air.
 *
 * pigateway's ATEM state must carry onAirDetail for rules 4, 6 and 7 to decide anything; until it does, the
 * check reads "unknown" and picam asks instead of cutting.
 */
export type OnAirState = "off-air" | "on-air" | "unknown";

export type ProgramSource = "plain" | "superSource" | "media" | "unknown";

export interface UpstreamKeyerDetail {
  keyer: number;
  onAir: boolean;
  inTransition: boolean;
  /** ATEM input of the fill source, or null when not known for certain. */
  fillSource: number | null;
  /** DVE keyers show their fill in a moving box; they always count as on air when on air or moving. */
  kind: "dve" | "normal" | "unknown";
}

export interface OnAirDetail {
  programSource: ProgramSource;
  pictureInPicture: boolean | "unknown";
  upstreamKeyers: UpstreamKeyerDetail[] | "unknown";
}

export interface AtemStateSnapshot {
  connected?: unknown;
  programInput?: unknown;
  transition?: { inTransition?: unknown } | null;
  fadeToBlack?: { inTransition?: unknown; fullyBlack?: unknown } | null;
  downstreamKeyers?: Array<{ onAir?: unknown; inTransition?: unknown }> | null;
  onAirDetail?: unknown;
}

function readDetail(raw: unknown): OnAirDetail | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Partial<OnAirDetail>;
  const source: ProgramSource =
    d.programSource === "plain" || d.programSource === "superSource" || d.programSource === "media" ? d.programSource : "unknown";
  const pip: boolean | "unknown" = typeof d.pictureInPicture === "boolean" ? d.pictureInPicture : "unknown";
  const keyers = Array.isArray(d.upstreamKeyers) ? (d.upstreamKeyers as UpstreamKeyerDetail[]) : "unknown";
  return { programSource: source, pictureInPicture: pip, upstreamKeyers: keyers };
}

/** Decides the on-air state of one camera's ATEM input from pigateway's ATEM state. Pure. */
export function onAirFromAtemState(state: unknown, atemInput: number): OnAirState {
  if (!state || typeof state !== "object") return "unknown";
  const s = state as AtemStateSnapshot;
  if (s.connected !== true) return "unknown";
  if (typeof s.programInput !== "number" || !Number.isFinite(s.programInput)) return "unknown";
  // Rule 2: a running transition or fade may carry the camera on the program output.
  if (s.transition?.inTransition === true) return "on-air";
  if (s.fadeToBlack?.inTransition === true) return "on-air";
  // Rule 3: downstream keys (as before).
  if (Array.isArray(s.downstreamKeyers)) {
    for (const k of s.downstreamKeyers) {
      if (k?.onAir === true || k?.inTransition === true) return "on-air";
    }
  }
  // Rule 1 continued: the detail picam needs for the rest. Missing = unknown.
  const detail = readDetail(s.onAirDetail);
  if (!detail) return "unknown";
  // Rule 4: a SuperSource or media player can show any input.
  if (detail.programSource === "superSource" || detail.programSource === "media") return "on-air";
  if (detail.programSource === "unknown") return "unknown";
  // Rule 5.
  if (s.programInput === atemInput) return "on-air";
  // Rule 6.
  if (detail.pictureInPicture === true) return "on-air";
  if (detail.pictureInPicture !== false) return "unknown";
  // Rule 7.
  if (detail.upstreamKeyers === "unknown") return "unknown";
  for (const k of detail.upstreamKeyers) {
    if (!k || (k.onAir !== true && k.inTransition !== true)) continue;
    if (k.kind === "dve") return "on-air";
    if (k.fillSource === null || k.fillSource === undefined) return "on-air";
    if (k.fillSource === atemInput) return "on-air";
  }
  // Rule 8.
  return "off-air";
}

/** Reads pigateway's ATEM state and decides for one input. Any failure is "unknown". */
export async function readOnAir(
  pigatewayUrl: string,
  atemInput: number,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 3000
): Promise<OnAirState> {
  try {
    const res = await fetchFn(`${pigatewayUrl.replace(/\/+$/, "")}/api/v1/atem`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return "unknown";
    return onAirFromAtemState(await res.json(), atemInput);
  } catch {
    return "unknown";
  }
}
