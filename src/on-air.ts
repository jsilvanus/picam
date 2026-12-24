/**
 * Whether a camera's picture may be on air, read from pigateway's ATEM state (GET /api/v1/atem).
 * picam never opens its own ATEM connection; pigateway owns it.
 *
 * "off-air"  : the ATEM is connected, program is another input, and no transition, fade or downstream key
 *              is running or on. The camera cannot be seen on the program output.
 * "on-air"   : the camera is the program input, or any transition / fade / key is involved.
 * "unknown"  : the state cannot be read, is stale or has an unexpected shape. Callers must treat it as on air.
 *
 * Limit: pigateway's ATEM state has no DVE or picture-in-picture field, so a camera shown inside a DVE
 * or PiP on another program input cannot be seen here. Keyers are treated as covering the program.
 */
export type OnAirState = "off-air" | "on-air" | "unknown";

export interface AtemStateSnapshot {
  connected?: unknown;
  programInput?: unknown;
  transition?: { inTransition?: unknown } | null;
  fadeToBlack?: { inTransition?: unknown; fullyBlack?: unknown } | null;
  downstreamKeyers?: Array<{ onAir?: unknown; inTransition?: unknown }> | null;
}

/** Decides the on-air state of one ATEM input from pigateway's ATEM state. Pure. */
export function onAirFromAtemState(state: unknown, atemInput: number): OnAirState {
  if (!state || typeof state !== "object") return "unknown";
  const s = state as AtemStateSnapshot;
  if (s.connected !== true) return "unknown";
  if (typeof s.programInput !== "number" || !Number.isFinite(s.programInput)) return "unknown";
  // A running transition, fade or key may carry the camera on the program output, so it counts as on air.
  if (s.transition?.inTransition === true) return "on-air";
  if (s.fadeToBlack?.inTransition === true) return "on-air";
  if (Array.isArray(s.downstreamKeyers)) {
    for (const k of s.downstreamKeyers) {
      if (k?.onAir === true || k?.inTransition === true) return "on-air";
    }
  }
  if (s.programInput === atemInput) return "on-air";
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
