import Fastify, { type FastifyInstance } from "fastify";
import type { AppConfig } from "./config.js";
import { CameraEventBroker } from "./events.js";
import { CameraService } from "./camera-service.js";
import { PipoePowerCycler } from "./power-cycler.js";
import { HealthLog } from "./health-log.js";
import { readOnAir } from "./on-air.js";
import { FreedUdpReceiver } from "./freed-receiver.js";
import { registerCameraRoutes } from "./camera-routes.js";
import { ActivityLog } from "./activity-log.js";
import { CameraActivityRecorder } from "./camera-activity.js";
import { decide, PUBLIC_ROUTES } from "./access.js";

export interface BuildAppResult {
  app: FastifyInstance;
  cameraService: CameraService;
  eventBroker: CameraEventBroker;
}

export function buildApp(config: AppConfig): BuildAppResult {
  const app = Fastify({
    // SSE clients (/events) keep their connection open for ever; without this app.close() waits on them
    // and a systemd stop hangs until SIGKILL.
    forceCloseConnections: true,
    logger: {
      level: process.env["NODE_ENV"] === "test" ? "silent" : "info"
    },
    // Routine successful requests are not logged in "quiet" mode (see the onResponse hook below).
    disableRequestLogging: config.requestLog !== "all"
  });

  if (config.requestLog === "quiet") {
    // Logs errors, slow requests and state-changing calls only, by route pattern (no query strings).
    app.addHook("onResponse", async (request, reply) => {
      const url = request.routeOptions?.url ?? "unmatched";
      if (url === "/events" || url === "/api/v1/events") return;
      const ms = reply.elapsedTime;
      const changing = request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
      if (reply.statusCode < 400 && ms < config.requestLogSlowMs && !changing) return;
      request.log.info({ method: request.method, route: url, statusCode: reply.statusCode, ms: Math.round(ms) }, "request");
    });
  }

  const eventBroker = new CameraEventBroker();

  const activityLog = config.activityLogFile
    ? new ActivityLog({ filePath: config.activityLogFile, maxBytes: config.activityLogMaxBytes, retentionMs: config.activityLogDays * 24 * 3600 * 1000 })
    : undefined;

  // Samples are read from the service, which is created below; the sampler runs only after start-up.
  let cameraServiceRef: CameraService | undefined;
  const activityRecorder = activityLog
    ? new CameraActivityRecorder({
        log: activityLog,
        intervalMs: config.activityIntervalMs,
        sample: async () => {
          const { cameras } = await cameraServiceRef!.activitySample();
          return { cameras, global: { freed: freedReceiver ? freedReceiver.getStats() : null } };
        }
      })
    : undefined;

  const cameraService = new CameraService({
    mode: config.mode,
    eventBroker,
    logger: app.log,
    nearLimitM: config.nearLimitM,
    blurCameras: config.blurCameras,
    blurReapplyMs: config.blurReapplyMs,
    freedTarget: config.freedTarget,
    cam1Name: config.cam1Name,
    cam1Host: config.cam1Host,
    cam1ViscaPort: config.cam1ViscaPort,
    cam1CgiPort: config.cam1CgiPort,
    cam1CgiUser: config.cam1CgiUser,
    cam1CgiPassword: config.cam1CgiPassword,
    cam2Name: config.cam2Name,
    cam2Host: config.cam2Host,
    cam2ViscaPort: config.cam2ViscaPort,
    cam2CgiPort: config.cam2CgiPort,
    cam2CgiUser: config.cam2CgiUser,
    cam2CgiPassword: config.cam2CgiPassword,
    mediaMtxRtspBaseUrl: config.mediaMtxRtspBaseUrl,
    mediaMtxRtmpBaseUrl: config.mediaMtxRtmpBaseUrl,
    mediaMtxApiUrl: config.mediaMtxApiUrl,
    pigatewayUrl: config.pigatewayUrl,
    presetsFilePath: config.presetsFilePath,
    thumbnailsDir: config.thumbnailsDir,
    keepStreams: config.keepStreams,
    streamIntentFilePath: config.streamIntentFilePath,
    powerCycler: config.pipoeUrl
      ? new PipoePowerCycler({ baseUrl: config.pipoeUrl, apiKey: config.pipoeApiKey, ports: config.poePorts })
      : undefined,
    healthOptions: { viscaHungAfterMs: config.viscaHungAfterMs },
    poeIntervalMs: config.activityPoeIntervalMs,
    activity: activityRecorder,
    healthLog: config.healthLogFile
      ? new HealthLog({
          filePath: config.healthLogFile,
          maxBytes: config.healthLogMaxBytes,
          heartbeatMs: config.healthLogHeartbeatMs
        })
      : undefined,
    autoCycle: config.autoCycle
      ? {
          offMs: config.autoCycleOffMs,
          cooldownMs: config.autoCycleCooldownMs,
          maxCuts: config.autoCycleMaxCuts,
          stableMs: config.autoCycleStableMs,
          stateFilePath: config.autoCycleStateFile,
          isLive: async () => {
            // Without pitube the broadcast state is unknown: throwing makes picam ask instead of cutting.
            if (!config.pitubeUrl) throw new Error("PICAM_PITUBE_URL is not set: broadcast state unknown");
            const res = await fetch(`${config.pitubeUrl.replace(/\/+$/, "")}/api/v1/status`, { signal: AbortSignal.timeout(3000) });
            if (!res.ok) throw new Error(`pitube status HTTP ${res.status}`);
            const body = (await res.json()) as { level?: string; state?: string };
            return body.level === "live" || body.level === "testing" || body.state === "live";
          },
          // During a live broadcast a frozen camera is cut only when pigateway's ATEM state says it is off air.
          onAirCheck: async (cameraId: string) => {
            const input = cameraId === "cam1" ? config.atemInputs.cam1 : cameraId === "cam2" ? config.atemInputs.cam2 : undefined;
            // No input set for this camera: unknown, so the automatic cut stays off for it.
            if (input === undefined) return "unknown";
            return readOnAir(config.pigatewayUrl, input);
          }
        }
      : undefined
  });

  cameraServiceRef = cameraService;
  app.addHook("onReady", async () => {
    await cameraService.init();
    await cameraService.syncStreams();
    // Only real cameras are probed (simulated ones are always alive). 0 turns it off.
    if (config.mode === "production") cameraService.startHealthMonitor(config.healthIntervalMs);
    if (config.mode === "production") activityRecorder?.start();
  });
  app.addHook("onClose", async () => {
    activityRecorder?.stop();
  });

  const freedReceiver =
    config.freedUdpPort !== undefined
      ? new FreedUdpReceiver({
          host: config.freedUdpHost,
          port: config.freedUdpPort,
          allowedIps: config.freedAllowedHosts,
          logger: app.log,
          onTelemetry: (t) => {
            cameraService.processFreedTelemetry(t);
          }
        })
      : undefined;
  let freedRetry: NodeJS.Timeout | undefined;
  if (freedReceiver) {
    // A busy port (for example pigateway still listening) must not stop picam; retry until it is free.
    const startFreed = async (): Promise<void> => {
      try {
        await freedReceiver.start();
      } catch (err) {
        app.log.error({ err }, "FreeD receiver could not bind; retrying in 15 s");
        freedRetry = setTimeout(() => void startFreed(), 15_000);
        freedRetry.unref();
      }
    };
    app.addHook("onReady", startFreed);
    app.addHook("onClose", async () => {
      if (freedRetry) clearTimeout(freedRetry);
      await freedReceiver.stop();
    });
  }

  // Access levels (docs/access-levels in piecosystem). `off` serves everything as before.
  if (config.access.mode !== "off") {
    const access = config.access;
    app.addHook("onRequest", async (request, reply) => {
      const pattern = request.routeOptions?.url ?? request.url.split("?")[0] ?? "";
      if (PUBLIC_ROUTES.has(`${request.method} ${pattern}`)) return;
      const decision = decide(request.method, pattern, request.headers.authorization, access.keys);
      if (decision.allowed) return;
      if (access.mode === "log") {
        request.log.warn({ event: "access_would_refuse", route: `${request.method} ${pattern}`, required: decision.required, presented: decision.presented ?? null });
        return;
      }
      return reply.code(decision.status).send({ error: decision.status === 401 ? "Unauthorized" : "Forbidden" });
    });
  }

  registerCameraRoutes(app, cameraService, eventBroker);

  // Camera activity record, newest first. Query: camera=cam1, kind=change|sample|freeze|command|global, since=ISO, limit=N.
  app.get<{ Querystring: { camera?: string; kind?: string; since?: string; limit?: string } }>("/api/v1/activity", async (request, reply) => {
    if (!activityLog) return reply.code(404).send({ error: { code: "ACTIVITY_LOG_OFF", message: "PICAM_ACTIVITY_LOG_FILE is off" } });
    const since = request.query.since ? Date.parse(request.query.since) : undefined;
    if (request.query.since && !Number.isFinite(since)) {
      return reply.code(400).send({ error: { code: "BAD_SINCE", message: "since must be an ISO time" } });
    }
    const items = activityLog.read({
      camera: request.query.camera,
      kind: request.query.kind,
      since,
      limit: request.query.limit ? Number.parseInt(request.query.limit, 10) : undefined
    });
    return { items, count: items.length };
  });
  app.get("/api/v1/freed/stats", async () => (freedReceiver ? freedReceiver.getStats() : { listening: false, port: null }));

  return { app, cameraService, eventBroker };
}
