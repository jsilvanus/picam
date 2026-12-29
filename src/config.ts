import { parsePoePorts } from "./power-cycler.js";
import { readAccessConfig, type AccessConfig } from "./access.js";
export interface AppConfig {
  host: string;
  /** Access levels: enforcement mode and one key per level (docs/access-levels). */
  access: AccessConfig;
  port: number;
  mode: "simulation" | "production";
  nearLimitM: number;
  /** Cameras whose privacy blur is sticky: re-applied after every preset recall (PICAM_BLUR_CAMERAS=cam1,cam2). */
  blurCameras: string[];
  /** Delay before the blur is re-applied after a recall, so the camera has finished moving (ms). */
  blurReapplyMs: number;
  /** Where cameras send FreeD while a stream runs (PICAM_FREED_TARGET=host:port). Unset = FreeD is not switched automatically. */
  freedTarget?: { addr: string; port: number } | undefined;
  /** UDP port to receive the cameras' FreeD telemetry on (PICAM_FREED_UDP_PORT). Unset = no receiver; telemetry can still be posted to /telemetry. */
  freedUdpPort?: number | undefined;
  freedUdpHost: string;
  /** Source IPs accepted for FreeD datagrams (PICAM_FREED_ALLOWED_HOSTS, comma list). Empty = any. */
  freedAllowedHosts: string[];
  /** Liveness probe interval in ms (PICAM_HEALTH_INTERVAL_MS, default 15000, 0 = off); production only. */
  healthIntervalMs: number;
  /** Cameras whose RTMP push is kept up (PICAM_KEEP_STREAMS=cam1,cam2). */
  keepStreams: string[];
  /** pipoe URL for hard power-cycles over PoE (PICAM_PIPOE_URL). Unset = power-cycle unavailable. */
  pipoeUrl?: string | undefined;
  pipoeApiKey?: string | undefined;
  /** Automatic PoE cycle of a frozen camera (PICAM_AUTO_CYCLE=1, default off). */
  autoCycle: boolean;
  autoCycleOffMs: number;
  autoCycleCooldownMs: number;
  /** Automatic cuts per camera before picam stops and asks (PICAM_AUTO_CYCLE_MAX_CUTS, default 2). */
  autoCycleMaxCuts: number;
  /** Continuous ok time that resets a camera's cut count (PICAM_AUTO_CYCLE_STABLE_MS, default 600000). */
  autoCycleStableMs: number;
  /** Where the cut counts are kept across restarts (PICAM_AUTO_CYCLE_STATE_FILE; "off" = memory only). */
  autoCycleStateFile?: string | undefined;
  /** Stop/start and FreeD intent across restarts (PICAM_STREAM_STATE_FILE; "off" = memory only). */
  streamIntentFilePath?: string | undefined;
  /** pitube URL; while it reports a live broadcast, auto-cycle asks instead (PICAM_PITUBE_URL). */
  pitubeUrl?: string | undefined;
  /**
   * ATEM input number of each camera, for the on-air check of an automatic cut (PICAM_ATEM_INPUT_CAM1/CAM2).
   * No default: a camera without its input set is never cut automatically during a live broadcast.
   */
  atemInputs: { cam1?: number | undefined; cam2?: number | undefined };
  /** VISCA-only failure time before "frozen" (PICAM_VISCA_HUNG_AFTER_MS, default 60000, 0 = off). */
  viscaHungAfterMs: number;
  /** Camera activity record: changes, command counts, minute samples (PICAM_ACTIVITY_LOG_FILE, default data/camera-activity.jsonl, "off" = none). */
  activityLogFile?: string | undefined;
  /** Rotation size of the activity record (PICAM_ACTIVITY_LOG_MAX_BYTES, default 4 MB). */
  activityLogMaxBytes: number;
  /** Days of activity record kept (PICAM_ACTIVITY_LOG_DAYS, default 30). */
  activityLogDays: number;
  /** PoE reading per camera from pipoe for the activity record (PICAM_ACTIVITY_POE_INTERVAL_MS, default 300000, min 60000, 0 = off). */
  activityPoeIntervalMs: number;
  /** Minute sample interval (PICAM_ACTIVITY_INTERVAL_MS, default 60000, min 10000). */
  activityIntervalMs: number;
  /** HTTP request logging: "quiet" logs only errors, slow requests and state-changing calls; "all" logs every request (PICAM_REQUEST_LOG, default quiet). */
  requestLog: "quiet" | "all";
  /** Requests at or above this duration are logged in quiet mode (PICAM_REQUEST_LOG_SLOW_MS, default 1000). */
  requestLogSlowMs: number;
  /** Persistent health log (PICAM_HEALTH_LOG_FILE, default data/health-log.jsonl, "off" = none). */
  healthLogFile?: string | undefined;
  /** Rotation size per file (PICAM_HEALTH_LOG_MAX_BYTES, default 5 MB); 4 rotated files are kept. */
  healthLogMaxBytes: number;
  /** Heartbeat line per camera (PICAM_HEALTH_LOG_HEARTBEAT_MS, default 600000). */
  healthLogHeartbeatMs: number;
  /** Camera id to pipoe port name/number (PICAM_POE_PORTS=cam1=7,cam2=8); default is the camera id. */
  poePorts: Record<string, string>;
  cam1Name: string;
  cam1Host: string;
  cam1ViscaPort: number;
  cam1CgiPort: number;
  cam1CgiUser?: string | undefined;
  cam1CgiPassword?: string | undefined;
  cam2Name: string;
  cam2Host: string;
  cam2ViscaPort: number;
  cam2CgiPort: number;
  cam2CgiUser?: string | undefined;
  cam2CgiPassword?: string | undefined;
  mediaMtxRtspBaseUrl?: string | undefined;
  /** MediaMTX control API, e.g. http://127.0.0.1:9997; used at startup to learn which camera paths are already live. */
  mediaMtxApiUrl?: string | undefined;
  mediaMtxRtmpBaseUrl?: string | undefined;
  pigatewayUrl: string;
  presetsFilePath?: string | undefined;
  thumbnailsDir?: string | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const mode = env["PICAM_MODE"] === "production" ? "production" : "simulation";
  const port = Number.parseInt(env["PICAM_PORT"] ?? "3102", 10);
  const host = env["PICAM_HOST"] ?? "0.0.0.0";
  const nearLimitM = Number.parseFloat(env["PICAM_NEAR_LIMIT_M"] ?? "5.0");
  const freedTarget = parseFreedTarget(env["PICAM_FREED_TARGET"]);
  const pigatewayUrl = env["PIGATEWAY_URL"]?.trim() || "http://127.0.0.1:3000";
  const presetsFilePath = env["PICAM_PRESETS_FILE"]?.trim() || undefined;
  const thumbnailsDir = env["PICAM_THUMBNAILS_DIR"]?.trim() || undefined;

  return {
    host,
    access: readAccessConfig(env, "PICAM"),
    port: Number.isNaN(port) ? 3102 : port,
    mode,
    nearLimitM: Number.isNaN(nearLimitM) ? 5.0 : nearLimitM,
    freedTarget,
    blurCameras: (env["PICAM_BLUR_CAMERAS"] ?? "").split(",").map((x) => x.trim()).filter(Boolean),
    blurReapplyMs: Math.max(0, Number.parseInt(env["PICAM_BLUR_REAPPLY_MS"] ?? "4000", 10) || 0),
    pigatewayUrl,
    presetsFilePath,
    thumbnailsDir,

    freedUdpPort: parseUdpPort(env["PICAM_FREED_UDP_PORT"]),
    freedUdpHost: env["PICAM_FREED_UDP_HOST"]?.trim() || "0.0.0.0",
    freedAllowedHosts: (env["PICAM_FREED_ALLOWED_HOSTS"] ?? "").split(",").map((x) => x.trim()).filter(Boolean),
    healthIntervalMs: Math.max(0, Number.parseInt(env["PICAM_HEALTH_INTERVAL_MS"] ?? "15000", 10) || 0),
    keepStreams: (env["PICAM_KEEP_STREAMS"] ?? "").split(",").map((x) => x.trim()).filter(Boolean),
    pipoeUrl: env["PICAM_PIPOE_URL"]?.trim() || undefined,
    pipoeApiKey: env["PICAM_PIPOE_API_KEY"]?.trim() || undefined,
    autoCycle: env["PICAM_AUTO_CYCLE"] === "1" || env["PICAM_AUTO_CYCLE"] === "true",
    autoCycleOffMs: Math.min(60_000, Math.max(1_000, Number.parseInt(env["PICAM_AUTO_CYCLE_OFF_MS"] ?? "10000", 10) || 10_000)),
    autoCycleCooldownMs: Math.max(60_000, Number.parseInt(env["PICAM_AUTO_CYCLE_COOLDOWN_MS"] ?? "900000", 10) || 900_000),
    autoCycleMaxCuts: Math.max(1, Number.parseInt(env["PICAM_AUTO_CYCLE_MAX_CUTS"] ?? "2", 10) || 2),
    autoCycleStableMs: Math.max(60_000, Number.parseInt(env["PICAM_AUTO_CYCLE_STABLE_MS"] ?? "600000", 10) || 600_000),
    streamIntentFilePath: (() => {
      const v = (env["PICAM_STREAM_STATE_FILE"] ?? "data/stream-state.json").trim();
      return v === "" || v === "off" ? undefined : v;
    })(),
    autoCycleStateFile: (() => {
      const v = (env["PICAM_AUTO_CYCLE_STATE_FILE"] ?? "data/auto-cycle-state.json").trim();
      return v === "" || v === "off" ? undefined : v;
    })(),
    pitubeUrl: env["PICAM_PITUBE_URL"]?.trim() || undefined,
    atemInputs: {
      cam1: parseAtemInput(env["PICAM_ATEM_INPUT_CAM1"]),
      cam2: parseAtemInput(env["PICAM_ATEM_INPUT_CAM2"])
    },
    healthLogFile: (() => {
      const v = (env["PICAM_HEALTH_LOG_FILE"] ?? process.env["PICAM_HEALTH_LOG_FILE"] ?? "data/health-log.jsonl").trim();
      return v === "" || v === "off" ? undefined : v;
    })(),
    healthLogMaxBytes: Math.max(65_536, Number.parseInt(env["PICAM_HEALTH_LOG_MAX_BYTES"] ?? "5242880", 10) || 5_242_880),
    healthLogHeartbeatMs: Math.max(60_000, Number.parseInt(env["PICAM_HEALTH_LOG_HEARTBEAT_MS"] ?? "600000", 10) || 600_000),
    activityLogFile: (() => {
      const v = (env["PICAM_ACTIVITY_LOG_FILE"] ?? "data/camera-activity.jsonl").trim();
      return v === "" || v === "off" ? undefined : v;
    })(),
    activityLogMaxBytes: Math.max(65_536, Number.parseInt(env["PICAM_ACTIVITY_LOG_MAX_BYTES"] ?? "4194304", 10) || 4_194_304),
    activityLogDays: Math.max(1, Number.parseInt(env["PICAM_ACTIVITY_LOG_DAYS"] ?? "30", 10) || 30),
    activityPoeIntervalMs: (() => {
      const n = Number.parseInt(env["PICAM_ACTIVITY_POE_INTERVAL_MS"] ?? "300000", 10);
      if (n === 0) return 0;
      return Math.max(60_000, Number.isNaN(n) ? 300_000 : n);
    })(),
    activityIntervalMs: Math.max(10_000, Number.parseInt(env["PICAM_ACTIVITY_INTERVAL_MS"] ?? "60000", 10) || 60_000),
    requestLog: env["PICAM_REQUEST_LOG"] === "all" ? "all" : "quiet",
    requestLogSlowMs: Math.max(0, Number.parseInt(env["PICAM_REQUEST_LOG_SLOW_MS"] ?? "1000", 10) || 1000),
    viscaHungAfterMs: Math.max(0, Number.parseInt(env["PICAM_VISCA_HUNG_AFTER_MS"] ?? "60000", 10) || 0),
    poePorts: parsePoePorts(env["PICAM_POE_PORTS"]),
    cam1Name: env["PICAM_CAM1_NAME"] ?? "Camera 1",
    cam1Host: env["PICAM_CAM1_HOST"] ?? "",
    cam1ViscaPort: Number.parseInt(env["PICAM_CAM1_VISCA_PORT"] ?? "52381", 10) || 52381,
    cam1CgiPort: Number.parseInt(env["PICAM_CAM1_CGI_PORT"] ?? "80", 10) || 80,
    cam1CgiUser: env["PICAM_CAM1_CGI_USER"] || undefined,
    cam1CgiPassword: env["PICAM_CAM1_CGI_PASSWORD"] || undefined,

    cam2Name: env["PICAM_CAM2_NAME"] ?? "Camera 2",
    cam2Host: env["PICAM_CAM2_HOST"] ?? "",
    cam2ViscaPort: Number.parseInt(env["PICAM_CAM2_VISCA_PORT"] ?? "52381", 10) || 52381,
    cam2CgiPort: Number.parseInt(env["PICAM_CAM2_CGI_PORT"] ?? "80", 10) || 80,
    cam2CgiUser: env["PICAM_CAM2_CGI_USER"] || undefined,
    cam2CgiPassword: env["PICAM_CAM2_CGI_PASSWORD"] || undefined,

    mediaMtxRtspBaseUrl: env["PICAM_MEDIAMTX_RTSP_BASE_URL"] || undefined,
    mediaMtxApiUrl: env["PICAM_MEDIAMTX_API_URL"] || (env["PICAM_MEDIAMTX_RTSP_BASE_URL"] ? "http://127.0.0.1:9997" : undefined),
    mediaMtxRtmpBaseUrl: env["PICAM_MEDIAMTX_RTMP_BASE_URL"] || undefined
  };
}

function parseFreedTarget(value: string | undefined): { addr: string; port: number } | undefined {
  const match = /^(.+):(\d{1,5})$/.exec(value?.trim() ?? "");
  if (!match) return undefined;
  const port = Number.parseInt(match[2]!, 10);
  return port > 0 && port < 65536 ? { addr: match[1]!, port } : undefined;
}

function parseUdpPort(value: string | undefined): number | undefined {
  const n = Number.parseInt(value?.trim() ?? "", 10);
  return Number.isInteger(n) && n >= 0 && n < 65536 ? n : undefined;
}

/** An ATEM input number from an env value; unset or invalid = undefined (the camera's automatic cut stays off). */
function parseAtemInput(raw: string | undefined): number | undefined {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isInteger(n) && n >= 1 && n <= 40 ? n : undefined;
}
