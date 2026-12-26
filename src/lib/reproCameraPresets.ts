/**
 * Barn camera brand presets, stream URL builders, and credential masking.
 * Real URLs stay on the server. API responses always mask user:pass.
 */

export const CAMERA_BRANDS = [
  "reolink",
  "ubiquiti_unifi",
  "wyze",
  "tapo",
  "amcrest",
  "hikvision_dahua",
  "axis",
  "generic_rtsp",
  "hls",
  "mjpeg_snapshot",
  "spare_phone",
] as const;
export type CameraBrand = (typeof CAMERA_BRANDS)[number];

export const STREAM_PROTOCOLS = ["rtsp", "hls", "mjpeg", "http_snapshot", "webrtc", "device_upload"] as const;
export type StreamProtocol = (typeof STREAM_PROTOCOLS)[number];

export type CameraConnectInput = {
  brand?: string | null;
  host?: string | null;
  port?: number | string | null;
  username?: string | null;
  password?: string | null;
  channel?: number | string | null;
  streamUrl?: string | null;
  snapshotUrl?: string | null;
  path?: string | null;
};

export type BuiltCameraUrls = {
  brand: CameraBrand;
  streamProtocol: StreamProtocol;
  streamUrl: string | null;
  snapshotUrl: string | null;
};

const BRAND_SET = new Set<string>(CAMERA_BRANDS);

export function isCameraBrand(value: unknown): value is CameraBrand {
  return typeof value === "string" && BRAND_SET.has(value);
}

function clipHost(value: unknown) {
  return typeof value === "string" ? value.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "") : "";
}

function asPort(value: unknown, fallback: number) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : fallback;
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

function asChannel(value: unknown, fallback = 1) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : fallback;
  return Number.isInteger(n) && n >= 0 && n <= 64 ? n : fallback;
}

function authPrefix(username?: string | null, password?: string | null) {
  const user = typeof username === "string" ? username.trim() : "";
  if (!user) return "";
  const pass = typeof password === "string" ? password : "";
  return `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@`;
}

function defaultProtocol(brand: CameraBrand): StreamProtocol {
  if (brand === "hls") return "hls";
  if (brand === "mjpeg_snapshot") return "http_snapshot";
  if (brand === "spare_phone") return "device_upload";
  return "rtsp";
}

/** Build stream and snapshot URLs from a brand preset plus host credentials. Direct URLs win when provided. */
export function buildCameraUrls(input: CameraConnectInput): BuiltCameraUrls {
  const brand = isCameraBrand(input.brand) ? input.brand : "generic_rtsp";
  const directStream = typeof input.streamUrl === "string" && input.streamUrl.trim() ? input.streamUrl.trim() : null;
  const directSnap = typeof input.snapshotUrl === "string" && input.snapshotUrl.trim() ? input.snapshotUrl.trim() : null;
  if (directStream || directSnap || brand === "spare_phone") {
    return {
      brand,
      streamProtocol: brand === "spare_phone" ? "device_upload" : defaultProtocol(brand),
      streamUrl: brand === "spare_phone" ? null : directStream,
      snapshotUrl: brand === "spare_phone" ? null : directSnap,
    };
  }

  const host = clipHost(input.host);
  if (!host) {
    return { brand, streamProtocol: defaultProtocol(brand), streamUrl: null, snapshotUrl: null };
  }
  const auth = authPrefix(input.username, input.password);
  const channel = asChannel(input.channel, brand === "reolink" ? 0 : 1);
  const path = typeof input.path === "string" && input.path.trim() ? input.path.trim().replace(/^\//, "") : "";

  if (brand === "reolink") {
    const port = asPort(input.port, 554);
    const httpPort = asPort(input.port, 80) === 554 ? 80 : asPort(input.port, 80);
    const ch = String(channel).padStart(2, "0");
    return {
      brand,
      streamProtocol: "rtsp",
      streamUrl: `rtsp://${auth}${host}:${port}/h264Preview_${ch}_main`,
      snapshotUrl: `http://${host}:${httpPort}/cgi-bin/api.cgi?cmd=Snap&channel=${channel}&rs=stayblz${input.username ? `&user=${encodeURIComponent(String(input.username))}` : ""}${input.password ? `&password=${encodeURIComponent(String(input.password))}` : ""}`,
    };
  }
  if (brand === "ubiquiti_unifi") {
    const port = asPort(input.port, 7447);
    return {
      brand,
      streamProtocol: "rtsp",
      streamUrl: `rtsp://${auth}${host}:${port}/${path || `channel${channel}`}`,
      snapshotUrl: null,
    };
  }
  if (brand === "wyze") {
    const port = asPort(input.port, 8554);
    return {
      brand,
      streamProtocol: "rtsp",
      streamUrl: `rtsp://${auth}${host}:${port}/${path || "live"}`,
      snapshotUrl: null,
    };
  }
  if (brand === "tapo") {
    const port = asPort(input.port, 554);
    return {
      brand,
      streamProtocol: "rtsp",
      streamUrl: `rtsp://${auth}${host}:${port}/${path || "stream1"}`,
      snapshotUrl: null,
    };
  }
  if (brand === "amcrest") {
    const port = asPort(input.port, 554);
    return {
      brand,
      streamProtocol: "rtsp",
      streamUrl: `rtsp://${auth}${host}:${port}/cam/realmonitor?channel=${channel}&subtype=0`,
      snapshotUrl: `http://${auth}${host}/cgi-bin/snapshot.cgi?channel=${channel}`,
    };
  }
  if (brand === "hikvision_dahua") {
    const port = asPort(input.port, 554);
    const hikChannel = `${channel}01`;
    return {
      brand,
      streamProtocol: "rtsp",
      streamUrl: path
        ? `rtsp://${auth}${host}:${port}/${path}`
        : `rtsp://${auth}${host}:${port}/Streaming/Channels/${hikChannel}`,
      snapshotUrl: `http://${auth}${host}/ISAPI/Streaming/channels/${hikChannel}/picture`,
    };
  }
  if (brand === "axis") {
    const port = asPort(input.port, 554);
    return {
      brand,
      streamProtocol: "rtsp",
      streamUrl: `rtsp://${auth}${host}:${port}/axis-media/media.amp`,
      snapshotUrl: `http://${auth}${host}/axis-cgi/jpg/image.cgi`,
    };
  }
  if (brand === "hls") {
    const port = asPort(input.port, 443);
    const scheme = port === 80 ? "http" : "https";
    return {
      brand,
      streamProtocol: "hls",
      streamUrl: `${scheme}://${auth}${host}${port === 80 || port === 443 ? "" : `:${port}`}/${path || "stream.m3u8"}`,
      snapshotUrl: null,
    };
  }
  if (brand === "mjpeg_snapshot") {
    const port = asPort(input.port, 80);
    return {
      brand,
      streamProtocol: "http_snapshot",
      streamUrl: `http://${auth}${host}${port === 80 ? "" : `:${port}`}/${path || "video"}`,
      snapshotUrl: `http://${auth}${host}${port === 80 ? "" : `:${port}`}/${path || "snapshot.jpg"}`,
    };
  }
  const port = asPort(input.port, 554);
  return {
    brand: "generic_rtsp",
    streamProtocol: "rtsp",
    streamUrl: `rtsp://${auth}${host}:${port}/${path || "stream"}`,
    snapshotUrl: directSnap,
  };
}

export function urlHasCredentials(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return true;
  } catch {
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/@]+@/i.test(url)) return true;
  }
  return /[?&](user|username|password|pass|pwd)=/i.test(url);
}

/** Mask embedded credentials in RTSP/HTTP URLs and snapshot query strings. */
export function maskCameraUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  let masked = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@]+)@/i, "$1***:***@");
  masked = masked.replace(/([?&](?:user|username)=)[^&]*/gi, "$1***");
  masked = masked.replace(/([?&](?:password|pass|pwd)=)[^&]*/gi, "$1***");
  return masked;
}

export function supportedBrands() {
  return CAMERA_BRANDS.map((id) => ({
    id,
    protocol: defaultProtocol(id),
    label:
      id === "reolink" ? "Reolink"
      : id === "ubiquiti_unifi" ? "Ubiquiti UniFi Protect"
      : id === "wyze" ? "Wyze (RTSP / Bridge)"
      : id === "tapo" ? "TP-Link Tapo"
      : id === "amcrest" ? "Amcrest"
      : id === "hikvision_dahua" ? "Hikvision / Dahua"
      : id === "axis" ? "Axis"
      : id === "generic_rtsp" ? "Generic RTSP"
      : id === "hls" ? "HLS stream"
      : id === "mjpeg_snapshot" ? "MJPEG / HTTP snapshot"
      : "Spare phone / iPad stall cam",
  }));
}

export const RECOMMENDED_BARN_CAMERAS = [
  {
    id: "reolink-e1-outdoor-pro",
    name: "Reolink E1 Outdoor Pro",
    category: "Best Overall Barn Camera",
    badge: "Best Overall",
    priceRange: "$90–$130",
    nightVision: "Strong IR night vision plus color night mode",
    weatherRating: "Outdoor rated for dust, cold, and wet barns",
    why: "Wi-Fi or wired options, a wide stall view, and reliable night vision for overnight foaling watch.",
    connectionType: "Wi-Fi or Ethernet, RTSP",
    brand: "reolink" as CameraBrand,
    setupSteps: [
      "Mount the camera high in the foaling stall corner so the whole mare is in frame.",
      "Turn on RTSP in the Reolink app and note the camera IP address, username, and password.",
      "In Stayblz, choose Reolink, enter the IP and login, then tap Test connection.",
    ],
  },
  {
    id: "reolink-rlc-811a",
    name: "Reolink RLC-811A",
    category: "Best Overall Barn Camera",
    badge: "Best Overall",
    priceRange: "$80–$120",
    nightVision: "Strong IR night vision with a 4K stall view",
    weatherRating: "PoE outdoor camera rated for barns and cold nights",
    why: "Power-over-Ethernet stays up when barn Wi-Fi is weak, which matters on foaling night.",
    connectionType: "PoE Ethernet, RTSP",
    brand: "reolink" as CameraBrand,
    setupSteps: [
      "Run a PoE Ethernet cable to the stall and mount the camera above kicking height.",
      "Enable RTSP in the Reolink settings and write down the IP, username, and password.",
      "Add it in Stayblz as Reolink, test the snapshot, then assign the mare in that stall.",
    ],
  },
  {
    id: "tapo-c210",
    name: "TP-Link Tapo C210",
    category: "Best Budget Indoor Stall Camera",
    badge: "Best Budget",
    priceRange: "$25–$40",
    nightVision: "IR night vision for indoor stalls",
    weatherRating: "Indoor stall use",
    why: "Inexpensive pan-tilt camera that covers a foaling stall when you need a watch tonight.",
    connectionType: "Wi-Fi, RTSP",
    brand: "tapo" as CameraBrand,
    setupSteps: [
      "Create a camera account in the Tapo app and enable Camera Account / RTSP.",
      "Mount it in the stall with a clear view of the mare, not pointing at a bright doorway.",
      "In Stayblz, choose Tapo, enter the IP and camera-account login, then test the connection.",
    ],
  },
  {
    id: "tapo-c325wb",
    name: "TP-Link Tapo C325WB",
    category: "Best Budget Indoor Stall Camera",
    badge: "Best Budget",
    priceRange: "$50–$70",
    nightVision: "ColorPro low-light night vision",
    weatherRating: "Indoor / covered stall; better in dim barns than basic IR-only cams",
    why: "Color night vision helps the AI see a mare lying flat, a raised tail, or a foal on the stall floor.",
    connectionType: "Wi-Fi, RTSP",
    brand: "tapo" as CameraBrand,
    setupSteps: [
      "Enable the Tapo camera account and RTSP in the app.",
      "Place it high enough to see the mare stand, lie down, and foal without the water bucket blocking the view.",
      "Add it in Stayblz as Tapo, test a live frame, and turn on overnight watch.",
    ],
  },
  {
    id: "reolink-go-pt-ultra",
    name: "Reolink Go PT Ultra",
    category: "Best Remote Barn / No-Wi-Fi",
    badge: "Best Remote / 4G",
    priceRange: "$200–$280 plus a data plan",
    nightVision: "IR night vision with pan-tilt coverage",
    weatherRating: "Outdoor 4G camera for remote barns",
    why: "A cellular camera keeps watch when the foaling barn has no Wi-Fi.",
    connectionType: "4G LTE, RTSP when the camera is reachable",
    brand: "reolink" as CameraBrand,
    setupSteps: [
      "Install a data SIM, mount the camera where it has cell signal and a full stall view.",
      "Turn on RTSP if the model and plan allow a reachable stream, or use snapshot / spare-phone fallback.",
      "Add the reachable URL in Stayblz, test the connection, and keep overnight watch on.",
    ],
  },
  {
    id: "unifi-g5-flex",
    name: "Ubiquiti UniFi Protect G5 Flex",
    category: "Best Multi-Stall Pro Barn Network",
    badge: "Best Multi-Stall",
    priceRange: "$130–$180 plus UniFi Protect",
    nightVision: "IR night vision for indoor stalls",
    weatherRating: "Indoor stall camera on a barn network",
    why: "One UniFi system can cover every foaling stall with the same recorder and RTSP streams.",
    connectionType: "PoE / UniFi Protect RTSP",
    brand: "ubiquiti_unifi" as CameraBrand,
    setupSteps: [
      "Adopt the camera in UniFi Protect and enable the RTSP stream for that stall.",
      "Copy the RTSP URL from Protect. Keep the recorder on a UPS if the barn power flickers.",
      "Paste the stream URL into Stayblz as Ubiquiti UniFi, test a frame, and assign the mare.",
    ],
  },
  {
    id: "unifi-g5-bullet",
    name: "Ubiquiti UniFi Protect G5 Bullet",
    category: "Best Multi-Stall Pro Barn Network",
    badge: "Best Multi-Stall",
    priceRange: "$180–$230 plus UniFi Protect",
    nightVision: "IR night vision for indoor or covered stalls",
    weatherRating: "Weather-resistant bullet camera for barn aisles and stalls",
    why: "A tougher UniFi camera for dusty aisles and multi-stall foaling barns.",
    connectionType: "PoE / UniFi Protect RTSP",
    brand: "ubiquiti_unifi" as CameraBrand,
    setupSteps: [
      "Mount the bullet camera to cover the stall floor and enable RTSP in UniFi Protect.",
      "Confirm night vision is on and the mare is not lost in a dark corner.",
      "Add the RTSP URL in Stayblz, test the connection, and leave overnight watch enabled.",
    ],
  },
  {
    id: "spare-phone-stall-cam",
    name: "Spare Phone / iPad Stall Cam",
    category: "Best Zero-Hardware Option Tonight",
    badge: "Zero Hardware",
    priceRange: "$0 if you already have an old phone or iPad",
    nightVision: "Uses the device camera; keep a stall light or IR lamp on",
    weatherRating: "Indoor stall only; protect the device from dust and kicks",
    why: "Stayblz Zero-Hardware Stall Mode lets an old iPhone or iPad upload frames when you cannot install a barn camera tonight.",
    connectionType: "Stayblz app frame upload",
    brand: "spare_phone" as CameraBrand,
    setupSteps: [
      "Charge an old phone or iPad, turn on Stayblz, and mount it high in the stall out of reach.",
      "In Reproduction, add a Spare Phone camera and assign the mare.",
      "Leave the device uploading frames overnight. Stayblz analyzes each frame and alerts the team if labor starts.",
    ],
  },
] as const;
