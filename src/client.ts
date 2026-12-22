import type { CameraContext } from "./camera-context.js";
import type { ImageSettings, StreamSettings, StreamSettingsPatch } from "./camera-settings.js";
import type {
  CameraSnapshot,
  FreedState,
  FreedTarget,
  FocusMode
} from "./camera-adapter.js";
import type { PanTiltDirection, SmartFrameMode, ZoomAction } from "./visca-protocol.js";

export interface PiCamClientOptions {
  baseUrl: string;
  fetch?: typeof globalThis.fetch;
}

export class PiCamClient {
  private readonly baseUrl: string;
  private readonly customFetch: typeof globalThis.fetch;

  constructor(options: PiCamClientOptions | string) {
    if (typeof options === "string") {
      this.baseUrl = options.replace(/\/+$/, "");
      this.customFetch = globalThis.fetch;
    } else {
      this.baseUrl = options.baseUrl.replace(/\/+$/, "");
      this.customFetch = options.fetch ?? globalThis.fetch;
    }
  }

  private async request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const headers: Record<string, string> = {};
    if (options.body !== undefined && options.body !== null) {
      headers["content-type"] = "application/json";
    }
    const res = await this.customFetch(url, {
      ...options,
      headers: {
        ...headers,
        ...options.headers
      }
    });

    if (!res.ok) {
      let errBody: any;
      try {
        errBody = await res.json();
      } catch {
        errBody = { message: await res.text() };
      }
      const message = errBody?.error?.message ?? errBody?.message ?? `Request failed with status ${res.status}`;
      const err = new Error(message);
      (err as any).status = res.status;
      (err as any).code = errBody?.error?.code;
      throw err;
    }

    return (await res.json()) as T;
  }

  async health(): Promise<{ status: string; service: string }> {
    return this.request("/health");
  }

  /** Camera activity record (changes, command counts, minute samples), newest first. */
  async activity(query: { camera?: string | undefined; kind?: string | undefined; since?: string | undefined; limit?: number | undefined } = {}): Promise<{ items: Array<Record<string, unknown>>; count: number }> {
    const params = new URLSearchParams();
    if (query.camera) params.set("camera", query.camera);
    if (query.kind) params.set("kind", query.kind);
    if (query.since) params.set("since", query.since);
    if (query.limit) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.request(`/api/v1/activity${qs ? `?${qs}` : ""}`);
  }

  async listCameras(): Promise<{ items: CameraSnapshot[] }> {
    return this.request("/api/v1/cameras");
  }

  async getCamera(cameraId: string): Promise<CameraSnapshot> {
    return this.request(`/api/v1/cameras/${cameraId}`);
  }

  async moveCamera(
    cameraId: string,
    direction: PanTiltDirection,
    panSpeed?: number,
    tiltSpeed?: number
  ): Promise<{ cameraId: string; success: boolean; action: string }> {
    return this.request(`/api/v1/cameras/${cameraId}/move`, {
      method: "POST",
      body: JSON.stringify({ direction, panSpeed, tiltSpeed })
    });
  }

  async zoomCamera(
    cameraId: string,
    action: ZoomAction,
    speed?: number
  ): Promise<{ cameraId: string; success: boolean; action: string }> {
    return this.request(`/api/v1/cameras/${cameraId}/zoom`, {
      method: "POST",
      body: JSON.stringify({ action, speed })
    });
  }

  async recallPreset(
    cameraId: string,
    presetId: number
  ): Promise<{ cameraId: string; success: boolean; action: string }> {
    return this.request(`/api/v1/cameras/${cameraId}/presets/${presetId}/recall`, {
      method: "POST"
    });
  }

  async getPreset(
    cameraId: string,
    presetId: number
  ): Promise<{ cameraId: string; presetId: number; stored: boolean; preset: unknown }> {
    return this.request(`/api/v1/cameras/${cameraId}/presets/${presetId}`);
  }

  async savePreset(
    cameraId: string,
    presetId: number,
    name?: string
  ): Promise<{ cameraId: string; success: boolean; action: string }> {
    return this.request(`/api/v1/cameras/${cameraId}/presets/${presetId}/save`, {
      method: "POST",
      body: JSON.stringify({ name })
    });
  }

  async resetPreset(
    cameraId: string,
    presetId: number
  ): Promise<{ cameraId: string; success: boolean; action: string }> {
    return this.request(`/api/v1/cameras/${cameraId}/presets/${presetId}/reset`, {
      method: "POST"
    });
  }

  async savePresetThumbnail(
    cameraId: string,
    presetId: number,
    thumbnail: string
  ): Promise<{ cameraId: string; presetId: number; success: boolean; action: string; camera: CameraSnapshot }> {
    return this.request(`/api/v1/cameras/${cameraId}/presets/${presetId}/thumbnail`, {
      method: "POST",
      body: JSON.stringify({ thumbnail })
    });
  }

  async setSmartFrame(
    cameraId: string,
    mode: SmartFrameMode
  ): Promise<{ cameraId: string; success: boolean; action: string }> {
    return this.request(`/api/v1/cameras/${cameraId}/smartframe`, {
      method: "POST",
      body: JSON.stringify({ mode })
    });
  }

  async setPower(
    cameraId: string,
    on: boolean
  ): Promise<{ cameraId: string; success: boolean; action: string }> {
    return this.request(`/api/v1/cameras/${cameraId}/power`, {
      method: "POST",
      body: JSON.stringify({ on })
    });
  }

  async powerCycle(
    cameraId: string,
    options: { offMs?: number; force?: boolean } = {}
  ): Promise<{ success: boolean; cameraId: string; port: string; health: string; result: unknown }> {
    return this.request(`/api/v1/cameras/${cameraId}/power-cycle`, { method: "POST", body: JSON.stringify(options) });
  }

  async getPower(cameraId: string): Promise<{ cameraId: string; power: "on" | "standby" | "unreachable" }> {
    return this.request(`/api/v1/cameras/${cameraId}/power`);
  }

  async getFreed(cameraId: string): Promise<{ cameraId: string; freed: FreedState }> {
    return this.request(`/api/v1/cameras/${cameraId}/freed`);
  }

  async setFreed(
    cameraId: string,
    enabled: boolean,
    target?: FreedTarget
  ): Promise<{ cameraId: string; success: boolean; action: string; freed: FreedState }> {
    return this.request(`/api/v1/cameras/${cameraId}/freed`, {
      method: "POST",
      body: JSON.stringify({ enabled, target })
    });
  }

  async setPrivacyBlur(
    cameraId: string,
    enabled: boolean
  ): Promise<{ cameraId: string; success: boolean; action: string }> {
    return this.request(`/api/v1/cameras/${cameraId}/privacy-blur`, {
      method: "POST",
      body: JSON.stringify({ enabled })
    });
  }

  async getContext(cameraId: string): Promise<CameraContext> {
    return this.request(`/api/v1/cameras/${cameraId}/context`);
  }

  async testCamera(cameraId: string): Promise<{ cameraId: string; success: boolean; probes: { visca: boolean; http: boolean; rtsp: boolean } }> {
    return this.request(`/api/v1/cameras/${cameraId}/test`, {
      method: "POST"
    });
  }

  async getSettings(cameraId: string): Promise<{ cameraId: string; stream: StreamSettings; image: ImageSettings; writeAllowed: boolean }> {
    return this.request(`/api/v1/cameras/${cameraId}/settings`);
  }

  async setStreamSettings(cameraId: string, patch: StreamSettingsPatch): Promise<{ cameraId: string; stream: StreamSettings; note: string }> {
    return this.request(`/api/v1/cameras/${cameraId}/settings/stream`, { method: "PUT", body: JSON.stringify(patch) });
  }

  async setFocusMode(
    cameraId: string,
    mode: FocusMode
  ): Promise<{ cameraId: string; success: boolean; action: string }> {
    return this.request(`/api/v1/cameras/${cameraId}/focus`, {
      method: "POST",
      body: JSON.stringify({ mode })
    });
  }

  async startStream(
    cameraId: string,
    options: { restart?: boolean } = {}
  ): Promise<{
    cameraId: string;
    streaming: boolean;
    streamUrl: string | null;
    action: "started" | "already-streaming" | "restarted";
    targetMatches: boolean | null;
    message: string;
  }> {
    return this.request(`/api/v1/cameras/${cameraId}/stream/start${options.restart ? "?restart=1" : ""}`, {
      method: "POST"
    });
  }

  async stopStream(
    cameraId: string
  ): Promise<{ cameraId: string; streaming: boolean; streamUrl: null; message: string }> {
    return this.request(`/api/v1/cameras/${cameraId}/stream/stop`, {
      method: "POST"
    });
  }
}
