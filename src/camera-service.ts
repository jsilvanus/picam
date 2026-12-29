import type { FastifyBaseLogger } from "fastify";
import type { CameraEventBroker } from "./events.js";
import { StreamIntent } from "./stream-intent.js";
import {
  type CameraAdapter,
  type CameraPreset,
  type CameraPresetCoordinates,
  type CameraSnapshot,
  type FocusMode,
  type FreedState,
  type FreedTarget,
  SimulatedCameraAdapter,
  UdpViscaCameraAdapter
} from "./camera-adapter.js";
import type { PanTiltDirection, SmartFrameMode, ZoomAction } from "./visca-protocol.js";
import type { ImageSettings, ImageSettingsPatch, StreamSettings, StreamSettingsPatch } from "./camera-settings.js";
import { PresetStore } from "./preset-store.js";
import { PipoePowerCycler, PowerCycleError } from "./power-cycler.js";
import { HealthTracker, type CameraHealth, type HealthOptions } from "./camera-health.js";
import type { HealthLog } from "./health-log.js";
import type { CameraActivityRecorder, CameraActivitySample } from "./camera-activity.js";

/** Service methods that a camera command goes through; each call is counted by the activity recorder. */
interface PoeReading {
  powerW: number | null;
  link: string;
  status: string;
  poeEnabled: boolean;
  at: string;
}

const ACTIVITY_COMMANDS = [
  "move", "zoom", "recallPreset", "savePreset", "savePresetThumbnail", "resetPreset", "setSmartFrame",
  "setPower", "setFreed", "setPrivacyBlur", "setFocusMode", "startStream", "stopStream", "powerCycle",
  "setStreamSettings", "setImageSettings"
] as const;
import { AutoCycleGuard } from "./auto-cycle-guard.js";
import { CameraContextTracker, type CameraContext } from "./camera-context.js";
import {
  CameraSettlingTracker,
  type FreedTelemetry,
  type SettlingEvent,
  type SettlingTrackerOptions
} from "./settling-tracker.js";

export interface CameraServiceOptions {
  mode: "simulation" | "production";
  eventBroker?: CameraEventBroker | undefined;
  logger?: FastifyBaseLogger | undefined;
  /** Near focus limit (metres) restored when privacy blur goes off. */
  nearLimitM?: number | undefined;
  /** Cameras whose privacy blur is sticky: re-applied after every preset recall. */
  blurCameras?: string[] | undefined;
  /** Delay (ms) before re-applying the blur after a recall. Default 4000. */
  blurReapplyMs?: number | undefined;
  /** When set, FreeD is switched on towards this target while a stream runs and off when it stops. */
  freedTarget?: { addr: string; port: number } | undefined;
  /** MediaMTX control API base; when set, running camera paths are picked up at startup. */
  mediaMtxApiUrl?: string | undefined;
  cam1Name?: string | undefined;
  cam1Host?: string | undefined;
  cam1ViscaPort?: number | undefined;
  cam1CgiPort?: number | undefined;
  cam1CgiUser?: string | undefined;
  cam1CgiPassword?: string | undefined;
  cam2Name?: string | undefined;
  cam2Host?: string | undefined;
  cam2ViscaPort?: number | undefined;
  cam2CgiPort?: number | undefined;
  cam2CgiUser?: string | undefined;
  cam2CgiPassword?: string | undefined;
  mediaMtxRtspBaseUrl?: string | undefined;
  mediaMtxRtmpBaseUrl?: string | undefined;
  pigatewayUrl?: string | undefined;
  presetsFilePath?: string | undefined;
  thumbnailsDir?: string | undefined;
  fetchFn?: typeof fetch | undefined;
  /** Cameras whose RTMP push picam restarts when the camera is healthy but not pushing (PICAM_KEEP_STREAMS). */
  keepStreams?: string[] | undefined;
  /** JSON file for stop/start and FreeD intent across restarts (PICAM_STREAM_STATE_FILE). Unset = memory only. */
  streamIntentFilePath?: string | undefined;
  /** Hard power-cycle through pipoe; unset = not available. */
  powerCycler?: PipoePowerCycler | undefined;
  presetStore?: PresetStore | undefined;
  settlingTrackerOptions?: SettlingTrackerOptions | undefined;
  /** Automatic PoE cycle of a frozen camera (PICAM_AUTO_CYCLE). Off when unset; needs powerCycler too. */
  autoCycle?: AutoCycleOptions | undefined;
  /** Persistent size-capped health log (PICAM_HEALTH_LOG_FILE); unset = none. */
  healthLog?: HealthLog | undefined;
  /** Options for each camera's HealthTracker (e.g. viscaHungAfterMs). */
  healthOptions?: HealthOptions | undefined;
  /** Camera activity recorder (PICAM_ACTIVITY_LOG_FILE); unset = no activity record. */
  activity?: CameraActivityRecorder | undefined;
  /** How often pipoe is asked for each camera's PoE port for the activity record (ms, 0 = off). */
  poeIntervalMs?: number | undefined;
}

export interface AutoCycleOptions {
  /** PoE off time per cycle (default 10000 ms). */
  offMs?: number;
  /** Least time between two automatic cycles of one camera (default 900000 ms = 15 min). */
  cooldownMs?: number;
  /**
   * True while a broadcast is live. Throwing means the broadcast state is unknown: picam asks.
   * While live, a frozen camera is cut only when onAirCheck says "off-air" (checked before and right before the cut).
   */
  isLive?: () => Promise<boolean>;
  /** On-air state of one camera's ATEM input. Missing or "unknown" = on air: picam asks. */
  onAirCheck?: (cameraId: string) => Promise<"off-air" | "on-air" | "unknown">;
  /**
   * Window for "two cameras froze together" (ms, default 60000). A camera's cut waits this long after its freeze
   * began, and it counts as a wider outage if another camera was frozen within this window of it. 0 = no wait.
   */
  coincidenceMs?: number;
  now?: () => number;
  /** Automatic cuts per camera before picam stops and asks (default 2). */
  maxCuts?: number | undefined;
  /** Continuous ok time that counts as a stable recovery and resets the cut count (default 600000 ms). */
  stableMs?: number | undefined;
  /** File that keeps the cut counts across restarts; unset = memory only. */
  stateFilePath?: string | undefined;
}

function basicAuth(user?: string, password?: string): { user: string; password: string } | undefined {
  return user && password ? { user, password } : undefined;
}

/** FreeD on was asked for, but no target is configured (PICAM_FREED_TARGET). */
export class FreedTargetMissingError extends Error {
  constructor() {
    super("FreeD target is not configured (PICAM_FREED_TARGET)");
    this.name = "FreedTargetMissingError";
  }
}

export class CameraService {
  private readonly cameras = new Map<string, CameraAdapter>();
  private readonly eventBroker?: CameraEventBroker | undefined;
  private readonly logger?: FastifyBaseLogger | undefined;
  private readonly presetStore: PresetStore;
  private readonly settlingTracker: CameraSettlingTracker;
  private readonly context = new CameraContextTracker(Number.parseInt(process.env["PICAM_CONTEXT_STALE_MS"] ?? "3000", 10) || 3000);
  private readonly health = new Map<string, HealthTracker>();
  private healthTimer: NodeJS.Timeout | undefined;
  private readonly contextSig = new Map<string, string>();
  private readonly pigatewayUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly powerCycler?: PipoePowerCycler | undefined;
  private readonly cycling = new Set<string>();
  private readonly keepStreams: Set<string>;
  /** What people asked for last (stop, FreeD), kept across restarts. */
  private readonly streamIntent: StreamIntent;
  private healthRounds = 0;
  private readonly autoCycle?: AutoCycleOptions | undefined;
  private readonly healthOptions?: HealthOptions | undefined;
  private readonly healthLog?: HealthLog | undefined;
  private readonly activity?: CameraActivityRecorder | undefined;
  private readonly poeIntervalMs: number;
  private readonly poeCache = new Map<string, { fetchedAt: number; value: PoeReading | null }>();
  /** FreeD on/off as last set through setFreed (null = not set since start). */
  private readonly freedKnown = new Map<string, boolean>();
  private readonly lastAutoCycle = new Map<string, number>();
  private readonly autoCycleGuard?: AutoCycleGuard | undefined;
  private readonly approvalAsked = new Set<string>();
  /** When each camera entered "frozen" (clock time); removed when it leaves frozen. */
  private readonly frozenSince = new Map<string, number>();
  /** When each camera last entered "frozen", kept after recovery; used to spot two freezes close together. */
  private readonly lastFrozenAt = new Map<string, number>();
  /** Last automatic-cut decision per camera, for the health view: why picam asked or when it cut. */
  private readonly autoCycleLast = new Map<string, { cutAt: string | null; pending: { reason: string; at: string } | null }>();
  /** Cameras that should be blurred; set when blur is turned on, cleared by an explicit off or autofocus. */
  private readonly stickyBlur = new Set<string>();
  private readonly blurCameras: Set<string>;
  private readonly blurReapplyMs: number;
  private readonly blurTimers = new Map<string, NodeJS.Timeout>();

  constructor(options: CameraServiceOptions) {
    this.eventBroker = options.eventBroker;
    this.blurCameras = new Set(options.blurCameras ?? []);
    this.blurReapplyMs = options.blurReapplyMs ?? 4000;
    this.freedTarget = options.freedTarget;
    this.mediaMtxApiUrl = options.mediaMtxApiUrl?.replace(/\/+$/, "");
    this.logger = options.logger;
    this.pigatewayUrl = (options.pigatewayUrl ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.powerCycler = options.powerCycler;
    this.autoCycle = options.autoCycle;
    this.autoCycleGuard = options.autoCycle
      ? new AutoCycleGuard({
          maxCuts: options.autoCycle.maxCuts,
          stableMs: options.autoCycle.stableMs,
          filePath: options.autoCycle.stateFilePath,
          now: options.autoCycle.now
        })
      : undefined;
    this.healthOptions = options.healthOptions;
    this.healthLog = options.healthLog;
    this.activity = options.activity;
    this.poeIntervalMs = options.poeIntervalMs ?? 0;
    this.wrapCommands();
    this.keepStreams = new Set(options.keepStreams ?? []);
    this.streamIntent = new StreamIntent({ filePath: options.streamIntentFilePath });
    this.presetStore =
      options.presetStore ??
      new PresetStore({
        filePath: options.presetsFilePath,
        thumbnailsDir: options.thumbnailsDir
      });
    this.settlingTracker = new CameraSettlingTracker(options.settlingTrackerOptions);

    const cam1Label = options.cam1Name?.trim() || "Camera 1";
    const cam2Label = options.cam2Name?.trim() || "Camera 2";

    if (options.mode === "production" && options.cam1Host) {
      this.cameras.set(
        "cam1",
        new UdpViscaCameraAdapter({
          id: "cam1",
          label: cam1Label,
          host: options.cam1Host,
          viscaPort: options.cam1ViscaPort,
          cgiPort: options.cam1CgiPort,
          powerCgiOn: process.env["PICAM_CAM1_POWER_CGI_ON"] || undefined,
          powerCgiOff: process.env["PICAM_CAM1_POWER_CGI_OFF"] || undefined,
          auth: basicAuth(options.cam1CgiUser, options.cam1CgiPassword),
          rtspUrl: options.mediaMtxRtspBaseUrl ? `${options.mediaMtxRtspBaseUrl}/cam1` : undefined,
          rtmpServer: options.mediaMtxRtmpBaseUrl,
          rtmpKey: "cam1",
          nearLimitM: options.nearLimitM,
          monitorIntervalMs: Number.parseInt(process.env["PICAM_CAMERA_MONITOR_MS"] ?? "30000", 10) || 0,
          logger: options.logger
        })
      );
    } else {
      this.cameras.set("cam1", new SimulatedCameraAdapter("cam1", cam1Label));
    }

    if (options.mode === "production" && options.cam2Host) {
      this.cameras.set(
        "cam2",
        new UdpViscaCameraAdapter({
          id: "cam2",
          label: cam2Label,
          host: options.cam2Host,
          viscaPort: options.cam2ViscaPort,
          cgiPort: options.cam2CgiPort,
          powerCgiOn: process.env["PICAM_CAM2_POWER_CGI_ON"] || undefined,
          powerCgiOff: process.env["PICAM_CAM2_POWER_CGI_OFF"] || undefined,
          auth: basicAuth(options.cam2CgiUser, options.cam2CgiPassword),
          rtspUrl: options.mediaMtxRtspBaseUrl ? `${options.mediaMtxRtspBaseUrl}/cam2` : undefined,
          rtmpServer: options.mediaMtxRtmpBaseUrl,
          rtmpKey: "cam2",
          nearLimitM: options.nearLimitM,
          monitorIntervalMs: Number.parseInt(process.env["PICAM_CAMERA_MONITOR_MS"] ?? "30000", 10) || 0,
          logger: options.logger
        })
      );
    } else {
      this.cameras.set("cam2", new SimulatedCameraAdapter("cam2", cam2Label));
    }
  }

  async init(): Promise<void> {
    const defaultPresets: Record<string, CameraPreset[]> = {};
    for (const [id, cam] of this.cameras.entries()) {
      defaultPresets[id] = cam.getSnapshot().presets;
    }
    await this.presetStore.init(defaultPresets);

    for (const [id, cam] of this.cameras.entries()) {
      const presets = this.presetStore.getPresets(id);
      if (presets.length > 0) {
        cam.initPresets?.(presets);
      }
    }
  }

  list(): CameraSnapshot[] {
    return [...this.cameras.values()].map((cam) => cam.getSnapshot());
  }

  /** Asks the camera for its current state (connection and position) before a read. */
  async refresh(id?: string): Promise<void> {
    const cams = id ? [this.cameras.get(id)] : [...this.cameras.values()];
    await Promise.all(cams.map((cam) => cam?.refresh?.()));
  }

  get(id: string): CameraSnapshot | undefined {
    return this.cameras.get(id)?.getSnapshot();
  }

  async move(
    id: string,
    direction: PanTiltDirection,
    panSpeed?: number,
    tiltSpeed?: number
  ): Promise<CameraSnapshot> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    await cam.move(direction, panSpeed, tiltSpeed);
    this.context.driving(id, direction !== "stop");
    this.emitContext(id);
    const snapshot = cam.getSnapshot();

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: `move:${direction}`,
        position: snapshot.position
      }
    });

    return snapshot;
  }

  async zoom(id: string, action: ZoomAction, speed?: number): Promise<CameraSnapshot> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    await cam.zoom(action, speed);
    this.context.driving(id, action !== "stop");
    this.emitContext(id);
    const snapshot = cam.getSnapshot();

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: `zoom:${action}`,
        position: snapshot.position
      }
    });

    return snapshot;
  }

  async recallPreset(id: string, presetId: number): Promise<CameraSnapshot> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    this.settlingTracker.setTargetPreset(id, presetId);
    await cam.recallPreset(presetId);
    this.context.recall(id, presetId);
    this.emitContext(id);
    const snapshot = cam.getSnapshot();
    const preset = this.presetStore.getPreset(id, presetId);
    this.scheduleBlurReapply(id);

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: "preset:recall",
        presetId,
        targetPresetId: presetId,
        name: preset?.name,
        coordinates: preset?.coordinates,
        position: snapshot.position
      }
    });

    return snapshot;
  }

  async savePreset(
    id: string,
    presetId: number,
    name?: string,
    coordinates?: CameraPresetCoordinates,
    thumbnail?: string
  ): Promise<CameraSnapshot> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    let resolvedCoordinates = coordinates;
    if (!resolvedCoordinates) {
      try {
        const res = await this.fetchFn(`${this.pigatewayUrl}/api/v1/cameras/${id}/freed`);
        if (res.ok) {
          const body = (await res.json()) as any;
          if (body?.telemetry) {
            resolvedCoordinates = {
              pan: body.telemetry.pan,
              tilt: body.telemetry.tilt,
              roll: body.telemetry.roll,
              zoom: body.telemetry.zoom,
              focus: body.telemetry.focus
            };
          }
        }
      } catch (err) {
        this.logger?.debug({ err, id }, "Could not fetch FreeD telemetry from pigateway");
      }
    }

    if (!resolvedCoordinates) {
      const pos = cam.getSnapshot().position;
      resolvedCoordinates = {
        pan: pos.pan,
        tilt: pos.tilt,
        zoom: pos.zoom
      };
    }

    await cam.savePreset(presetId, name, resolvedCoordinates);
    if (thumbnail) {
      await cam.savePresetThumbnail(presetId, thumbnail);
    }

    const saved = await this.presetStore.savePreset(
      id,
      presetId,
      name,
      resolvedCoordinates,
      thumbnail
    );

    const snapshot = cam.getSnapshot();

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: "preset:save",
        presetId,
        name: saved.name,
        thumbnail: saved.thumbnail,
        coordinates: saved.coordinates,
        position: snapshot.position
      }
    });

    return snapshot;
  }

  async savePresetThumbnail(id: string, presetId: number, thumbnail: string): Promise<CameraSnapshot> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    const saved = await this.presetStore.saveThumbnail(id, presetId, thumbnail);
    await cam.savePresetThumbnail(presetId, saved.thumbnail ?? thumbnail);
    const snapshot = cam.getSnapshot();

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: "preset:thumbnail",
        presetId,
        name: saved.name,
        thumbnail: saved.thumbnail,
        position: snapshot.position
      }
    });

    return snapshot;
  }

  async resetPreset(id: string, presetId: number): Promise<CameraSnapshot> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    await cam.resetPreset(presetId);
    await this.presetStore.deletePreset(id, presetId);
    const snapshot = cam.getSnapshot();

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: "preset:reset",
        presetId,
        position: snapshot.position
      }
    });

    return snapshot;
  }

  /** Starts the liveness probes of all cameras (read-only). intervalMs 0 = off. */
  startHealthMonitor(intervalMs: number): void {
    if (intervalMs <= 0 || this.healthTimer) return;
    for (const id of this.cameras.keys()) this.health.set(id, new HealthTracker(id, this.healthOptions));
    const round = async (): Promise<void> => {
      // Phase 1: probe every camera and record the states. Phase 2 needs all of them, to tell one frozen
      // camera from a wider outage where several are frozen at once.
      const changes = new Map<string, CameraHealth | null>();
      await Promise.all(
        [...this.cameras].map(async ([id, cam]) => {
          const tracker = this.health.get(id)!;
          let changed: CameraHealth | null;
          try {
            const probeStart = Date.now();
            const probed = await cam.probe();
            this.activity?.probeDone(id, Date.now() - probeStart);
            this.noteActivityState(id);
            changed = tracker.record(probed);
          } catch (err) {
            this.logger?.warn({ err, camera: id }, "Health probe round failed");
            this.healthLog?.event(id, "probe-error", { error: err instanceof Error ? err.message : String(err) });
            return;
          }
          changes.set(id, changed);
          if (changed?.state === "frozen") {
            this.frozenSince.set(id, this.clock());
            this.lastFrozenAt.set(id, this.clock());
          }
          if (tracker.get().state !== "frozen") this.frozenSince.delete(id);
          this.healthLog?.round(tracker.get(), Boolean(changed));
          if (changed) {
            const lastT = changed.transitions[changed.transitions.length - 1];
            this.activity?.health(id, lastT?.from ?? "", changed.state, { failing: changed.failing, okForMs: lastT?.okForMs ?? null });
          }
          if (changed) {
            const last = changed.transitions[changed.transitions.length - 1];
            this.logger?.warn(
              { camera: id, state: changed.state, failing: changed.failing, okForMs: last?.okForMs },
              "Camera health changed"
            );
            this.eventBroker?.emit({ type: "health", data: changed });
            if (changed.state !== "frozen") {
              this.approvalAsked.delete(id);
              const last = this.autoCycleLast.get(id);
              if (last?.pending) this.autoCycleLast.set(id, { cutAt: last.cutAt, pending: null });
            }
          }
          this.autoCycleGuard?.observe(id, tracker.get().state);
        })
      );
      await Promise.all(
        [...changes].map(async ([id, changed]) => {
          const tracker = this.health.get(id)!;
          if (tracker.get().state === "frozen") await this.maybeAutoCycle(id, { wideOutage: this.isWideOutage(id) });
          // After a power-cycle, reboot or power cut the camera comes back without its RTMP push.
          // Check right after it turns ok, then every 4th round.
          if (tracker.get().state === "ok" && (changed?.state === "ok" || this.healthRounds % 4 === 0)) {
            await this.keepStream(id);
          }
        })
      );
      this.healthRounds++;
    };
    this.healthTimer = setInterval(() => void round(), intervalMs);
    this.healthTimer.unref();
    void round();
  }

  /**
   * Automatic recovery of a frozen camera: one PoE cycle, at most once per cooldown.
   * Never while a broadcast is live; then it emits a health "approval-needed" event once per freeze instead.
   * Returns what it did, for logs and tests.
   */
  async maybeAutoCycle(
    id: string,
    mode: { wideOutage?: boolean } = {}
  ): Promise<"off" | "cooldown" | "hold" | "approval-needed" | "wide-outage" | "limit-reached" | "cycled" | "failed"> {
    const opts = this.autoCycle;
    if (!opts || !this.powerCycler) return "off";
    const now = (opts.now ?? Date.now)();
    // Several cameras frozen at once is a wider problem (switch, PoE, network): never cut automatically.
    if (mode.wideOutage) {
      this.askApproval(id, "wide-outage");
      return "wide-outage";
    }
    // A fresh freeze waits its coincidence window, so a second camera freezing a few seconds later is still seen.
    const since = this.frozenSince.get(id);
    if (since !== undefined && this.coincidenceWindow() > 0 && now - since < this.coincidenceWindow()) return "hold";
    const last = this.lastAutoCycle.get(id);
    if (last !== undefined && now - last < (opts.cooldownMs ?? 900_000)) return "cooldown";
    // "live" = pitube says live; "unknown" = pitube could not say (asks, as for live); "not-live" = cut as before.
    let broadcast: "live" | "not-live" | "unknown" = "not-live";
    if (opts.isLive) {
      try {
        broadcast = (await opts.isLive()) ? "live" : "not-live";
      } catch (err) {
        // Unknown broadcast state counts as live: never cut a picture that might be on air.
        broadcast = "unknown";
        this.logger?.warn({ err, camera: id }, "Could not read broadcast state; not auto-cycling");
      }
    }
    if (broadcast === "unknown") {
      this.askApproval(id, "live");
      return "approval-needed";
    }
    if (broadcast === "live") {
      const air = await this.onAirState(id);
      if (air !== "off-air") {
        this.askApproval(id, air === "on-air" ? "on-air" : "live");
        return "approval-needed";
      }
    }
    // The count is saved before the cut, so a restart in the middle cannot give a fresh allowance.
    if (this.autoCycleGuard) {
      if (!this.autoCycleGuard.canCut(id)) {
        this.askApproval(id, "limit");
        return "limit-reached";
      }
      if (broadcast === "live") {
        // Check again right before the cut: the picture may have gone on air since the first check.
        const air = await this.onAirState(id);
        if (air !== "off-air") {
          this.askApproval(id, air === "on-air" ? "on-air" : "live");
          return "approval-needed";
        }
      }
      try {
        this.autoCycleGuard.recordCut(id);
      } catch (err) {
        this.logger?.warn({ err, camera: id }, "Could not save the automatic cut count; not auto-cycling");
        this.healthLog?.event(id, "auto-cycle-failed", { error: err instanceof Error ? err.message : String(err) });
        return "failed";
      }
    }
    this.lastAutoCycle.set(id, now);
    try {
      await this.powerCycle(id, { offMs: opts.offMs ?? 10_000 });
      this.autoCycleLast.set(id, { cutAt: new Date(now).toISOString(), pending: null });
      this.logger?.warn({ camera: id, cuts: this.autoCycleGuard?.count(id) }, "Frozen camera power-cycled automatically");
      this.healthLog?.event(id, "auto-cycle", { cuts: this.autoCycleGuard?.count(id) });
      return "cycled";
    } catch (err) {
      this.logger?.warn({ err, camera: id }, "Automatic power-cycle failed");
      this.healthLog?.event(id, "auto-cycle-failed", { error: err instanceof Error ? err.message : String(err) });
      return "failed";
    }
  }

  private clock(): number {
    return (this.autoCycle?.now ?? Date.now)();
  }

  private coincidenceWindow(): number {
    return Math.max(0, this.autoCycle?.coincidenceMs ?? 60_000);
  }

  /**
   * True when another camera is frozen now, or was frozen within the coincidence window of this camera's freeze
   * (before or after it). Freezes seconds apart in different probe rounds are still seen as one wider outage.
   */
  private isWideOutage(id: string): boolean {
    const since = this.frozenSince.get(id) ?? this.clock();
    const window = this.coincidenceWindow();
    for (const [other, at] of this.lastFrozenAt) {
      if (other === id) continue;
      if (this.health.get(other)?.get().state === "frozen") return true;
      if (at >= since - window) return true;
    }
    return false;
  }

  /** On-air state from the check the host gave; any missing or failing check is "unknown" (treated as on air). */
  private async onAirState(id: string): Promise<"off-air" | "on-air" | "unknown"> {
    const check = this.autoCycle?.onAirCheck;
    if (!check) return "unknown";
    try {
      return await check(id);
    } catch (err) {
      this.logger?.warn({ err, camera: id }, "Could not read on-air state; treating as on air");
      return "unknown";
    }
  }

  /** Raises the approval-needed event once per freeze of one camera, with the reason. */
  private askApproval(id: string, reason: "live" | "on-air" | "limit" | "wide-outage"): void {
    const at = new Date((this.autoCycle?.now ?? Date.now)()).toISOString();
    const prev = this.autoCycleLast.get(id);
    this.autoCycleLast.set(id, { cutAt: prev?.cutAt ?? null, pending: { reason, at } });
    if (this.approvalAsked.has(id)) return;
    this.approvalAsked.add(id);
    this.logger?.warn({ camera: id, reason }, "Frozen camera: power-cycle needs approval; no automatic cut");
    this.healthLog?.event(id, "approval-needed", { reason });
    const health = this.health.get(id)?.get();
    if (health) this.eventBroker?.emit({ type: "health", data: { ...health, recovery: "approval-needed" } });
  }

  /**
   * Hard power-cycle over PoE (pipoe). Called by hand, or by maybeAutoCycle when PICAM_AUTO_CYCLE is on.
   * Refused (reason "healthy") while the health monitor says the camera is ok, unless force is set,
   * because cutting power also cuts the camera's SDI picture to the switcher.
   */
  async powerCycle(
    id: string,
    options: { offMs?: number; force?: boolean } = {}
  ): Promise<{ cameraId: string; port: string; health: string; result: unknown }> {
    if (!this.cameras.has(id)) throw new Error(`Camera '${id}' not found`);
    if (!this.powerCycler) throw new PowerCycleError("Power-cycle is not configured (set PICAM_PIPOE_URL)", 503);
    const health = this.health.get(id)?.get().state ?? "unknown";
    if (health === "ok" && !options.force) {
      throw new PowerCycleError(
        `Camera ${id} looks healthy; a power-cycle cuts its picture. Add force to do it anyway`,
        409
      );
    }
    if (this.cycling.has(id)) throw new PowerCycleError(`A power-cycle of ${id} is already running`, 409);
    this.cycling.add(id);
    const port = this.powerCycler.portFor(id);
    this.logger?.warn({ camera: id, port, health, force: Boolean(options.force) }, "Power-cycling camera over PoE");
    this.healthLog?.event(id, "power-cycle", { port, health, force: Boolean(options.force) });
    this.eventBroker?.emit({ type: "camera", data: { id, action: "power:cycle-start" } });
    try {
      const result = await this.powerCycler.cycle(id, options.offMs);
      this.eventBroker?.emit({ type: "camera", data: { id, action: "power:cycle-done" } });
      return { cameraId: id, port, health, result };
    } catch (err) {
      this.eventBroker?.emit({ type: "camera", data: { id, action: "power:cycle-failed" } });
      throw err;
    } finally {
      this.cycling.delete(id);
    }
  }

  /**
   * Restarts the RTMP push of a PICAM_KEEP_STREAMS camera when the camera says it is stopped.
   * Read-first: does nothing when it streams or the state is unknown. Returns true when it started the push.
   */
  async keepStream(id: string): Promise<boolean> {
    const cam = this.cameras.get(id);
    if (!cam || !this.keepStreams.has(id) || this.cycling.has(id)) return false;
    // Someone pressed OFF: leave the camera off until someone presses ON.
    if (this.streamIntent.isUserStopped(id)) return false;
    try {
      if ((await cam.getRtmpState()) !== "stopped") return false;
      this.logger?.warn({ camera: id }, "RTMP push is stopped; restarting it (PICAM_KEEP_STREAMS)");
      await cam.startStream();
      this.eventBroker?.emit({ type: "camera", data: { id, action: "stream:start", streaming: true } });
      await this.restoreFreed(id);
      return true;
    } catch (err) {
      this.logger?.warn({ err, camera: id }, "Could not restart the RTMP push");
      return false;
    }
  }

  /** Wraps the command methods so each call is counted, timed and followed by a state check. Only when recording. */
  private wrapCommands(): void {
    const activity = this.activity;
    if (!activity) return;
    const self = this as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const name of ACTIVITY_COMMANDS) {
      const original = self[name]!.bind(this);
      self[name] = async (...args: unknown[]) => {
        const started = Date.now();
        const id = String(args[0]);
        try {
          const result = await original(...args);
          activity.command(id, name, { ok: true, ms: Date.now() - started });
          if (name === "setFreed") this.freedKnown.set(id, Boolean(args[1]));
          this.noteActivityState(id);
          return result;
        } catch (err) {
          activity.command(id, name, { ok: false, ms: Date.now() - started, error: err instanceof Error ? err.message : String(err) });
          this.noteActivityState(id);
          throw err;
        }
      };
    }
  }

  /** Passes the camera's cached state to the recorder, which writes a change line only when something differs. */
  private noteActivityState(id: string): void {
    const cam = this.cameras.get(id);
    if (!cam || !this.activity) return;
    const snap = cam.getSnapshot();
    this.activity.state(id, {
      streaming: snap.streaming,
      connection: snap.connection,
      freedOn: this.freedKnown.get(id) ?? this.streamIntent.getFreedOn(id) ?? false
    });
  }

  /**
   * One minute's view for the activity recorder. Uses cached state and probe results only, plus one MediaMTX
   * list call (MediaMTX, not the cameras) for publisher and reader counts.
   */
  async activitySample(): Promise<{ cameras: CameraActivitySample[] }> {
    const mtx = new Map<string, { ready: boolean; readers: number }>();
    let mtxOk = false;
    if (this.mediaMtxApiUrl) {
      try {
        const res = await this.fetchFn(`${this.mediaMtxApiUrl}/v3/paths/list`, { signal: AbortSignal.timeout(3000) });
        if (res.ok) {
          const body = (await res.json()) as { items?: Array<{ name?: string; ready?: boolean; readers?: unknown }> };
          for (const item of body.items ?? []) {
            if (item.name) mtx.set(item.name, { ready: Boolean(item.ready), readers: Array.isArray(item.readers) ? item.readers.length : 0 });
          }
          mtxOk = true;
        }
      } catch {
        mtxOk = false; // the sample then says null for MediaMTX, not "no publisher"
      }
    }
    const cameras: CameraActivitySample[] = [];
    for (const [id, cam] of this.cameras) {
      const snap = cam.getSnapshot();
      const h = this.health.get(id)?.get();
      cameras.push({
        camera: id,
        connection: snap.connection,
        streamTarget: snap.streaming,
        keepStream: this.keepStreams.has(id),
        freedOn: this.freedKnown.get(id) ?? this.streamIntent.getFreedOn(id) ?? false,
        health: h?.state ?? null,
        probes: h?.probes ?? null,
        probeMs: null,
        mediamtx: this.mediaMtxApiUrl ? (mtxOk ? (mtx.get(id) ?? { ready: false, readers: 0 }) : null) : null,
        poe: await this.readPoe(id)
      });
    }
    return { cameras };
  }

  /** PoE reading from pipoe at most every poeIntervalMs per camera. Keeps the last good reading when pipoe is silent. */
  private async readPoe(id: string): Promise<PoeReading | null> {
    if (!this.powerCycler || this.poeIntervalMs <= 0) return null;
    const now = Date.now();
    const cached = this.poeCache.get(id);
    if (cached && now - cached.fetchedAt < this.poeIntervalMs) return cached.value;
    const state = await this.powerCycler.portState(id);
    const value: PoeReading | null = state ? { ...state, at: new Date(now).toISOString() } : (cached?.value ?? null);
    this.poeCache.set(id, { fetchedAt: now, value });
    if (state) this.activity?.state(id, { poeLink: state.link, poeStatus: state.status, poeOn: state.poeEnabled });
    return value;
  }

  /** Automatic PoE cut status of one camera for the health view: enabled, cuts counted, last cut, pending reason. */
  autoCycleStatus(id: string): {
    enabled: boolean;
    cuts: number;
    maxCuts: number | null;
    lastCutAt: string | null;
    pending: { reason: string; at: string } | null;
  } {
    const last = this.autoCycleLast.get(id);
    return {
      enabled: Boolean(this.autoCycle && this.powerCycler),
      cuts: this.autoCycleGuard?.count(id) ?? 0,
      maxCuts: this.autoCycleGuard ? this.autoCycleGuard.limit : null,
      lastCutAt: last?.cutAt ?? null,
      pending: last?.pending ?? null
    };
  }

  getHealth(id: string): CameraHealth | null {
    if (!this.cameras.has(id)) return null;
    return this.health.get(id)?.get() ?? null;
  }

  async testCamera(id: string) {
    const cam = this.cameras.get(id);
    if (!cam) throw new Error(`Camera '${id}' not found`);
    const probes = await cam.probe();
    return {
      cameraId: id,
      success: probes.visca && probes.http && probes.rtsp,
      probes
    };
  }

  /**
   * Ends a pending recall that the settling tracker will never report: the camera was already at the preset
   * (no motion at all), the preset has no stored coordinates, or it stopped somewhere else.
   * Still for RECALL_STILL_MS after the recall (or after the last motion) = landed.
   */
  private resolveRecall(
    cameraId: string,
    telemetry: FreedTelemetry,
    presets: CameraPreset[],
    event: SettlingEvent | null
  ): void {
    const pending = this.context.pendingRecall(cameraId);
    if (!pending) return;
    const preset = presets.find((p) => p.id === pending.presetId);
    const atPreset = preset?.coordinates ? this.settlingTracker.matchesCoordinates(telemetry, preset.coordinates) : false;
    if (event?.action === "motion:settled" || event?.action === "motion:stopped") {
      this.context.landed(cameraId, atPreset ? pending.presetId : null);
      return;
    }
    if (this.settlingTracker.isCameraMoving(cameraId)) return;
    const stillMs = Number.parseInt(process.env["PICAM_RECALL_STILL_MS"] ?? "1500", 10) || 1500;
    if (pending.movedSinceRecall) return; // it moved: wait for the tracker's settle (or the timeout)
    if (atPreset && pending.sinceMs >= stillMs) this.context.landed(cameraId, pending.presetId);
    else if (!atPreset && pending.sinceMs >= stillMs * 2) this.context.landed(cameraId, null);
  }

  /** Motion state of a camera for consumers (preset, settled/moving, position, stale). */
  getContext(id: string): CameraContext | null {
    const snap = this.cameras.get(id)?.getSnapshot();
    if (!snap) return null;
    this.context.focus(id, snap.privacyBlur, snap.focusMode);
    return this.context.get(id);
  }

  private emitContext(id: string): void {
    const snap = this.cameras.get(id)?.getSnapshot();
    if (snap) this.context.focus(id, snap.privacyBlur, snap.focusMode);
    const sig = this.context.signature(id);
    if (this.contextSig.get(id) === sig) return;
    this.contextSig.set(id, sig);
    this.eventBroker?.emit({ type: "context", data: this.context.get(id) });
  }

  processFreedTelemetry(telemetry: FreedTelemetry): SettlingEvent | null {
    const cameraId =
      telemetry.camId === 101 || telemetry.camId === 1
        ? "cam1"
        : telemetry.camId === 102 || telemetry.camId === 2
          ? "cam2"
          : `cam${telemetry.camId}`;

    const presets = this.presetStore.getPresets(cameraId);
    const event = this.settlingTracker.ingestTelemetry(cameraId, telemetry, presets);
    this.context.telemetry(
      cameraId,
      { pan: telemetry.pan, tilt: telemetry.tilt, zoom: telemetry.zoom },
      this.settlingTracker.isCameraMoving(cameraId)
    );
    if (event?.action === "preset:settled" && event.presetId !== undefined) this.context.settledOn(cameraId, event.presetId);
    else this.resolveRecall(cameraId, telemetry, presets, event);
    this.emitContext(cameraId);
    if (event) {
      this.eventBroker?.emit({
        type: "camera",
        data: {
          id: cameraId,
          action: event.action,
          presetId: event.presetId,
          name: event.name,
          position: event.position,
          coordinates: event.coordinates
        }
      });
    }
    return event;
  }

  async getThumbnailFile(
    cameraId: string,
    presetId: number
  ): Promise<{ buffer: Buffer; contentType: string } | null> {
    return this.presetStore.getThumbnailFile(cameraId, presetId);
  }

  getPreset(cameraId: string, presetId: number) {
    return this.presetStore.getPreset(cameraId, presetId);
  }

  getPresetStore(): PresetStore {
    return this.presetStore;
  }

  getSettlingTracker(): CameraSettlingTracker {
    return this.settlingTracker;
  }

  async setSmartFrame(id: string, mode: SmartFrameMode): Promise<CameraSnapshot> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    await cam.setSmartFrame(mode);
    const snapshot = cam.getSnapshot();

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: `smartframe:${mode}`,
        smartFrame: snapshot.smartFrame
      }
    });

    return snapshot;
  }

  async setPower(id: string, on: boolean): Promise<CameraSnapshot> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    await cam.setPower(on);
    const snapshot = cam.getSnapshot();

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: `power:${on ? "on" : "standby"}`
      }
    });

    return snapshot;
  }

  /** VISCA power state: on, standby, or unreachable. */
  async getPower(id: string): Promise<"on" | "standby" | "unreachable"> {
    const cam = this.cameras.get(id);
    if (!cam) throw new Error(`Camera '${id}' not found`);
    return cam.getPowerState();
  }

  async getFreed(id: string): Promise<FreedState> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }
    return cam.getFreed();
  }

  /**
   * The stream as the camera reports it (read now, not the flag picam keeps), with what people asked for.
   * `streaming` is null when the camera does not answer with a recognised state.
   */
  async readStreamState(id: string): Promise<{ state: string; streaming: boolean | null; userStopped: boolean; freedOn: boolean | null }> {
    const cam = this.requireCamera(id);
    const rtmp = await cam.getRtmpState();
    return {
      state: rtmp ?? "unknown",
      streaming: rtmp === null ? null : rtmp === "streaming",
      userStopped: this.streamIntent.isUserStopped(id),
      freedOn: this.streamIntent.getFreedOn(id)
    };
  }

  /** FreeD on or off, towards the configured target when switching on. Independent of the RTMP push. */
  async switchFreed(id: string, enabled: boolean): Promise<FreedState> {
    const target = this.freedTarget;
    if (enabled && !target) {
      throw new FreedTargetMissingError();
    }
    const camId = 100 + (Number.parseInt(id.replace(/\D/g, ""), 10) || 0);
    return this.setFreed(id, enabled, enabled && target ? { camId, addr: target.addr, port: target.port } : undefined);
  }

  async setFreed(id: string, enabled: boolean, target?: FreedTarget): Promise<FreedState> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    const freed = await cam.setFreed(enabled, target);
    try {
      this.streamIntent.setFreedOn(id, enabled);
    } catch (err) {
      this.logger?.warn({ err, camera: id }, "Could not save the FreeD state");
    }

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: `freed:${enabled ? "on" : "off"}`
      }
    });

    return freed;
  }

  /**
   * A preset recall brings the camera's stored focus back. For a camera in PICAM_BLUR_CAMERAS whose
   * blur is on, the blur is applied again once the move is done, so it holds on every preset.
   */
  private scheduleBlurReapply(id: string): void {
    if (!this.blurCameras.has(id) || !this.stickyBlur.has(id)) return;
    clearTimeout(this.blurTimers.get(id));
    const timer = setTimeout(() => {
      this.blurTimers.delete(id);
      if (!this.stickyBlur.has(id)) return;
      this.setPrivacyBlur(id, true).catch((err) => {
        this.logger?.warn({ camera: id, err }, "Could not re-apply privacy blur after preset recall");
      });
    }, this.blurReapplyMs);
    timer.unref?.();
    this.blurTimers.set(id, timer);
  }

  async setPrivacyBlur(id: string, enabled: boolean): Promise<CameraSnapshot> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    await cam.setPrivacyBlur(enabled);
    if (enabled) this.stickyBlur.add(id);
    else this.stickyBlur.delete(id);
    const snapshot = cam.getSnapshot();

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: `privacyblur:${enabled ? "on" : "off"}`,
        privacyBlur: snapshot.privacyBlur
      }
    });

    this.emitContext(id);
    return snapshot;
  }

  async setFocusMode(id: string, mode: FocusMode): Promise<CameraSnapshot> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    await cam.setFocusMode(mode);
    if (mode === "auto") this.stickyBlur.delete(id);
    const snapshot = cam.getSnapshot();

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: `focus:${mode}`,
        focusMode: snapshot.focusMode,
        privacyBlur: snapshot.privacyBlur
      }
    });

    this.emitContext(id);
    return snapshot;
  }

  async startStream(id: string, options: { restart?: boolean } = {}): Promise<{ snapshot: CameraSnapshot; streamUrl: string | null; action: string; targetMatches: boolean | null }> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    const { streamUrl, action, targetMatches } = await cam.startStream(options);
    this.recordUserStopped(id, false);
    const snapshot = cam.getSnapshot();

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: "stream:start",
        streaming: true
      }
    });

    return { snapshot, streamUrl, action, targetMatches };
  }

  async getStreamSettings(id: string): Promise<StreamSettings> {
    return this.requireCamera(id).getStreamSettings();
  }

  async setStreamSettings(id: string, patch: StreamSettingsPatch): Promise<StreamSettings> {
    const settings = await this.requireCamera(id).setStreamSettings(patch);
    this.eventBroker?.emit({ type: "camera", data: { id, action: "settings:stream" } });
    return settings;
  }

  async getImageSettings(id: string): Promise<ImageSettings> {
    return this.requireCamera(id).getImageSettings();
  }

  async setImageSettings(id: string, patch: ImageSettingsPatch): Promise<ImageSettings> {
    const settings = await this.requireCamera(id).setImageSettings(patch);
    this.eventBroker?.emit({ type: "camera", data: { id, action: "settings:image" } });
    return settings;
  }

  private requireCamera(id: string): CameraAdapter {
    const cam = this.cameras.get(id);
    if (!cam) throw new Error(`Camera '${id}' not found`);
    return cam;
  }

  async stopStream(id: string): Promise<CameraSnapshot> {
    const cam = this.cameras.get(id);
    if (!cam) {
      throw new Error(`Camera '${id}' not found`);
    }

    await cam.stopStream();
    this.recordUserStopped(id, true);
    const snapshot = cam.getSnapshot();

    this.eventBroker?.emit({
      type: "camera",
      data: {
        id,
        action: "stream:stop",
        streaming: false
      }
    });

    return snapshot;
  }

  /** Failures are logged, never fatal. */
  private readonly mediaMtxApiUrl: string | undefined;
  private readonly freedTarget: { addr: string; port: number } | undefined;

  /** Records a person's stop or start. A failure to save is logged; the camera state is already changed. */
  private recordUserStopped(id: string, stopped: boolean): void {
    try {
      this.streamIntent.setUserStopped(id, stopped);
    } catch (err) {
      this.logger?.warn({ err, camera: id }, "Could not save the stop; it may not stick over a restart");
    }
  }

  /**
   * Recovery after a power cut, freeze or picam restart: when picam brings a push back, FreeD comes back on
   * too, unless someone last set FreeD off. RTMP commands from a person never change FreeD.
   */
  private async restoreFreed(id: string): Promise<void> {
    const target = this.freedTarget;
    if (!target) return;
    if (this.streamIntent.getFreedOn(id) === false) return;
    try {
      const camId = 100 + (Number.parseInt(id.replace(/\D/g, ""), 10) || 0);
      await this.setFreed(id, true, { camId, addr: target.addr, port: target.port });
    } catch (err) {
      this.logger?.warn({ err, camera: id }, "Restoring FreeD after recovery failed");
    }
  }

  /**
   * After a restart a camera may still be pushing its stream. Ask MediaMTX which paths are live,
   * mark those cameras as streaming and switch FreeD on for them, as a stream start would.
   */
  async syncStreams(): Promise<void> {
    if (!this.mediaMtxApiUrl) return;
    try {
      const res = await this.fetchFn(`${this.mediaMtxApiUrl}/v3/paths/list`);
      if (!res.ok) return;
      const body = (await res.json()) as { items?: Array<{ name?: string; ready?: boolean }> };
      for (const item of body.items ?? []) {
        const cam = item.name ? this.cameras.get(item.name) : undefined;
        if (!cam || !item.ready || !cam.markStreaming) continue;
        cam.markStreaming(true);
        await this.restoreFreed(item.name!);
      }
    } catch (err) {
      this.logger?.warn({ err }, "Could not read stream state from MediaMTX");
    }
  }

  async close(): Promise<void> {
    if (this.healthTimer) clearInterval(this.healthTimer);
    for (const t of this.blurTimers.values()) clearTimeout(t);
    this.blurTimers.clear();
    for (const cam of this.cameras.values()) {
      await cam.close();
    }
  }
}
