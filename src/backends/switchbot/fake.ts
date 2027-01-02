import { signedHeaders } from "./sign.ts";

export interface FakeFrame {
  deviceId: string;
  name: string;
  imageUrl: string;
  online?: boolean;
  battery?: number;
  /** As SwitchBot documents the first generation: its status doesn't say whether it is online. */
  firstGeneration?: boolean;
  /** Fields that SwitchBot might add one day, in the list and in the status. */
  listed?: Record<string, unknown>;
  reported?: Record<string, unknown>;
}

export type FakeUploadBehavior =
  /** Accepts the picture and shows it after `drawMs`. */
  | "normal"
  /** Says success and changes nothing, as the real service sometimes does. */
  | "ignored"
  /** The status changes within seconds, but the wall keeps its old picture. */
  | "stuck"
  /** Shows the picture, but only after five times the usual wait. */
  | "slow"
  | "offline"
  | "upload_limit"
  | "too_large"
  | "rate_limited"
  | "dead_link"
  | "network_error";

export interface FakeUpload {
  deviceId: string;
  /** The link or base64, exactly as it arrived. */
  image: string;
  at: number;
  behavior: FakeUploadBehavior;
  /** What came beside the picture. */
  extra: Record<string, unknown>;
}

interface Pending {
  deviceId: string;
  imageUrl: string;
  showAt: number;
  image: string | null;
}

/** What it takes to go on after a restart. Without the pictures themselves, which nobody needs then. */
export interface FakeState {
  shown: [deviceId: string, imageUrl: string][];
  pending: Pending[];
  uploadCount: number;
}

/**
 * An in-memory SwitchBot v1.1 API that behaves the way the real one was observed to. It checks
 * signatures. Use `fetch` directly in tests, or put it behind an HTTP server for local runs.
 */
export class FakeSwitchBot {
  readonly token = "fake-token";
  readonly secret = "fake-secret";
  readonly uploads: FakeUpload[] = [];
  /** How long after an upload the status starts reporting the new picture. */
  drawMs = 60_000;
  /** What the next uploads do, first to last. Falls back to "normal". */
  readonly nextUploads: FakeUploadBehavior[] = [];
  /** Commands other than a picture, as they arrived. */
  readonly commands: { deviceId: string; command: string; parameter: unknown }[] = [];
  readonly knownCommands = ["next", "previous"];
  requestCount = 0;
  /** What is really on each wall, which the status can get wrong. */
  readonly walls = new Map<string, string>();

  readonly #frames: Map<string, FakeFrame>;
  /** Changes a frame from outside, as the SwitchBot app would. */
  changeElsewhere(deviceId: string, imageUrl: string): void {
    const frame = this.#frames.get(deviceId);
    if (frame) frame.imageUrl = imageUrl;
  }

  /** Adds fields that nobody has heard of yet. */
  learn(deviceId: string, fields: Pick<FakeFrame, "listed" | "reported">): void {
    const frame = this.#frames.get(deviceId);
    if (frame) Object.assign(frame, fields);
  }

  setOnline(deviceId: string, online: boolean): void {
    const frame = this.#frames.get(deviceId);
    if (frame) frame.online = online;
  }

  readonly #pending: Pending[] = [];
  #uploadCount = 0;
  readonly #now: () => number;

  constructor(frames: FakeFrame[], now: () => number = Date.now) {
    this.#frames = new Map(frames.map((frame) => [frame.deviceId, { ...frame }]));
    this.#now = now;
  }

  state(): FakeState {
    return {
      shown: [...this.#frames.values()].map(({ deviceId, imageUrl }) => [deviceId, imageUrl]),
      pending: this.#pending.map((change) => ({ ...change, image: null })),
      uploadCount: this.#uploadCount,
    };
  }

  restore({ shown, pending, uploadCount }: FakeState): void {
    for (const [deviceId, imageUrl] of shown) this.changeElsewhere(deviceId, imageUrl);
    this.#pending.push(...pending);
    this.#uploadCount = uploadCount;
  }

  /** Lets go of what arrived, which only tests look at. The pictures would pile up in a relay that runs on. */
  forget(): void {
    this.uploads.length = 0;
    this.commands.length = 0;
    this.walls.clear();
    for (const change of this.#pending) change.image = null;
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    this.requestCount++;
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    const expected = await signedHeaders(
      { token: this.token, secret: this.secret },
      Number(request.headers.get("t")),
      request.headers.get("nonce") ?? "",
    );
    if (
      request.headers.get("Authorization") !== expected.Authorization ||
      request.headers.get("sign") !== expected.sign
    ) {
      return Response.json({ message: "Unauthorized" }, { status: 401 });
    }

    if (request.method === "GET" && pathname === "/v1.1/devices") {
      return ok({
        deviceList: [...this.#frames.values()].map((frame) => ({
          deviceId: frame.deviceId,
          deviceName: frame.name,
          deviceType: typeOf(frame),
          enableCloudService: true,
          hubDeviceId: "",
          ...frame.listed,
        })),
        infraredRemoteList: [],
      });
    }

    const match = /^\/v1\.1\/devices\/([^/]+)\/(status|commands)$/.exec(pathname);
    const frame = match?.[1] ? this.#frames.get(decodeURIComponent(match[1])) : undefined;
    if (!match || !frame) return Response.json({ statusCode: 152, body: {}, message: "not found" });

    if (match[2] === "status") {
      this.#settle();
      return ok({
        deviceId: frame.deviceId,
        deviceType: typeOf(frame),
        hubDeviceId: "",
        battery: frame.battery ?? 100,
        displayMode: 0,
        // The real one signs the link again each time.
        imageUrl: frame.imageUrl.replace(/([?&]sig=)[^&]*/, `$1${this.requestCount}`),
        ...(!frame.firstGeneration && {
          onlineStatus: frame.online === false ? "offline" : "online",
        }),
        version: "V1.3-2.4",
        ...frame.reported,
      });
    }
    if (frame.online === false) return offline();
    return this.#upload(frame, await request.json());
  };

  #upload(frame: FakeFrame, body: unknown): Response {
    const { command = "", parameter } = body as {
      command?: string;
      parameter?: { imageBase64?: string; imageUrl?: string };
    };
    if (this.knownCommands.includes(command)) {
      this.commands.push({ deviceId: frame.deviceId, command, parameter });
      return ok({ deviceId: frame.deviceId, step: 1 });
    }
    const { imageUrl, imageBase64, ...extra } = parameter ?? {};
    const image = imageUrl ?? imageBase64;
    if (command !== "uploadImage" || typeof image !== "string") {
      return Response.json({ statusCode: 160, body: {}, message: "command not supported" });
    }
    const behavior = this.nextUploads.shift() ?? "normal";
    this.#uploadCount++;
    this.uploads.push({ deviceId: frame.deviceId, image, at: this.#now(), behavior, extra });
    switch (behavior) {
      case "network_error":
        throw new TypeError("connection reset");
      case "dead_link":
        return Response.json({
          statusCode: 190,
          body: {},
          message:
            "rpc error: code = Unknown desc = code=7302 message=prepare original image failed: status 404",
        });
      case "too_large":
        return Response.json({ message: "Request body is too large" }, { status: 413 });
      case "rate_limited":
        return Response.json({ message: "Too many requests" }, { status: 429 });
      case "upload_limit":
        return Response.json({ statusCode: 402, body: {}, message: "upload limit reached" });
      case "offline":
        return offline();
      case "ignored":
        return ok({});
      case "normal":
      case "slow":
      case "stuck":
        this.#pending.push({
          deviceId: frame.deviceId,
          imageUrl: `https://images.example/${frame.deviceId}/${this.#uploadCount}.jpg?sig=${this.requestCount}`,
          showAt:
            this.#now() +
            (behavior === "stuck" ? 8_000 : this.drawMs * (behavior === "slow" ? 5 : 1)),
          image: behavior === "stuck" ? null : image,
        });
        return ok({});
    }
  }

  #settle(): void {
    for (const change of this.#pending.splice(0)) {
      const frame = this.#frames.get(change.deviceId);
      if (change.showAt > this.#now()) this.#pending.push(change);
      else if (frame) {
        frame.imageUrl = change.imageUrl;
        if (change.image) this.walls.set(change.deviceId, change.image);
      }
    }
  }
}

const typeOf = ({ firstGeneration }: FakeFrame) =>
  firstGeneration ? "AI Art Frame" : "AI Art Frame 2";

function ok(body: unknown): Response {
  return Response.json({ statusCode: 100, body, message: "success" });
}

function offline(): Response {
  return Response.json({ statusCode: 161, body: {}, message: "device offline" });
}
