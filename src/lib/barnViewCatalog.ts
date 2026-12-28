/**
 * Curated Stayblz-compatible barn cameras and barn internet kits.
 * Battery, cloud-only, and cellular cameras that cannot expose RTSP or snapshots
 * stay on the incompatible list. Reolink Go PT Ultra is never compatible.
 */

export type CatalogBadge = "PoE" | "Wi-Fi" | "No-Wi-Fi Barn";

export type CompatibleCamera = {
  id: string;
  name: string;
  priceUsd: number;
  asin: string;
  amazonUrl: string;
  badges: CatalogBadge[];
  kind: "camera" | "network";
  setupSteps: string[];
};

export type IncompatibleCamera = {
  id: string;
  name: string;
  reason: string;
};

function amazonUrl(asin: string) {
  return `https://www.amazon.com/dp/${asin}`;
}

export const COMPATIBLE_CAMERAS: CompatibleCamera[] = [
  {
    id: "tapo-c210",
    name: "TP-Link Tapo C210",
    priceUsd: 28.99,
    asin: "B09Y8TLP25",
    amazonUrl: amazonUrl("B09Y8TLP25"),
    badges: ["Wi-Fi"],
    kind: "camera",
    setupSteps: [
      "Create a camera account in the Tapo app and turn on camera sharing.",
      "Mount the camera high in the stall with a clear view of the horse.",
      "Add it in Stayblz with the Barn Box, or send stall photos from a spare phone until the Barn Box is paired.",
    ],
  },
  {
    id: "reolink-rlc-520a",
    name: "Reolink RLC-520A",
    priceUsd: 62.99,
    asin: "B08LKC9BJ8",
    amazonUrl: amazonUrl("B08LKC9BJ8"),
    badges: ["PoE"],
    kind: "camera",
    setupSteps: [
      "Run one PoE Ethernet cable to the stall and mount the camera above kicking height.",
      "Turn on camera sharing in the Reolink app and note the camera username and password.",
      "Pair a Barn Box on the barn network so Stayblz never needs the camera opened to the internet.",
    ],
  },
  {
    id: "reolink-e1-pro",
    name: "Reolink E1 Pro",
    priceUsd: 64.99,
    asin: "B07THQDSBD",
    amazonUrl: amazonUrl("B07THQDSBD"),
    badges: ["Wi-Fi"],
    kind: "camera",
    setupSteps: [
      "Connect the E1 Pro to barn Wi-Fi in the Reolink app.",
      "Turn on camera sharing and keep the camera on the same barn network as the Barn Box.",
      "Add the stall in Stayblz, link the horse, and turn on the watch mode you need.",
    ],
  },
  {
    id: "reolink-rlc-810a",
    name: "Reolink RLC-810A",
    priceUsd: 84.99,
    asin: "B07K74GWX5",
    amazonUrl: amazonUrl("B07K74GWX5"),
    badges: ["PoE"],
    kind: "camera",
    setupSteps: [
      "Mount the 4K PoE camera to cover the stall floor and the mare's head and tail.",
      "Turn on camera sharing, then add the camera on the Barn Box.",
      "Use the sub-stream for AI Watch snapshots so overnight checks stay light.",
    ],
  },
  {
    id: "reolink-e1-zoom",
    name: "Reolink E1 Zoom",
    priceUsd: 109.99,
    asin: "B07Z841XYD",
    amazonUrl: amazonUrl("B07Z841XYD"),
    badges: ["Wi-Fi"],
    kind: "camera",
    setupSteps: [
      "Place the E1 Zoom where optical zoom can cover the stall without moving the mount.",
      "Turn on camera sharing in the Reolink app.",
      "Pair it through the Barn Box and confirm a stall photo lands in Stayblz.",
    ],
  },
  {
    id: "reolink-e1-outdoor-se-poe",
    name: "Reolink E1 Outdoor SE PoE",
    priceUsd: 119.99,
    asin: "B0CYGC7SCM",
    amazonUrl: amazonUrl("B0CYGC7SCM"),
    badges: ["PoE"],
    kind: "camera",
    setupSteps: [
      "Mount the outdoor PoE camera under the eave covering a paddock, walker, or barn aisle.",
      "Turn on camera sharing and keep power on the PoE switch, not barn Wi-Fi.",
      "Add it in Stayblz with location paddock, walker, or aisle.",
    ],
  },
  {
    id: "reolink-duo-floodlight-poe",
    name: "Reolink Duo Floodlight PoE",
    priceUsd: 161.49,
    asin: "B0BJQ9FT24",
    amazonUrl: amazonUrl("B0BJQ9FT24"),
    badges: ["PoE"],
    kind: "camera",
    setupSteps: [
      "Mount the dual-lens floodlight camera to cover a wide aisle, arena, or yard.",
      "Turn on camera sharing on the Reolink device.",
      "Connect it through the Barn Box and use stall-safety or custom watch.",
    ],
  },
  {
    id: "glinet-gl-x2000",
    name: "GL.iNet GL-X2000 4G Router",
    priceUsd: 175.99,
    asin: "B0DMNB4VZ3",
    amazonUrl: amazonUrl("B0DMNB4VZ3"),
    badges: ["No-Wi-Fi Barn"],
    kind: "network",
    setupSteps: [
      "Put a data SIM in the GL-X2000 and place it where the barn has cell signal.",
      "Connect PoE cameras or the Barn Box to the router.",
      "Stayblz talks to the bridge over that uplink. Do not use a battery 4G camera instead.",
    ],
  },
  {
    id: "starlink-mini",
    name: "Starlink Mini",
    priceUsd: 199.0,
    asin: "B0DH3PLZ6N",
    amazonUrl: amazonUrl("B0DH3PLZ6N"),
    badges: ["No-Wi-Fi Barn"],
    kind: "network",
    setupSteps: [
      "Give Starlink Mini a clear view of the sky and power it in the barn office or tack room.",
      "Connect the Barn Box and PoE switch to Starlink.",
      "Pair the bridge in Stayblz. Cameras stay on the local network.",
    ],
  },
];

export const INCOMPATIBLE_CAMERAS: IncompatibleCamera[] = [
  { id: "ring", name: "Ring", reason: "Cloud-only. Ring cameras cannot send Stayblz a stall photo or live barn view." },
  { id: "blink", name: "Blink", reason: "Battery cloud cameras. They cannot stay on for overnight Barn View." },
  { id: "google-nest", name: "Google Nest", reason: "Nest cameras stay inside Google's cloud and cannot feed the Barn Box." },
  { id: "arlo", name: "Arlo", reason: "Arlo cameras are cloud-first and do not provide a barn camera feed Stayblz can watch." },
  {
    id: "reolink-battery-4g",
    name: "Reolink battery / 4G LTE cameras",
    reason: "Battery and cellular Reolink models, including Go PT Ultra, sleep between clips and are not Stayblz-compatible.",
  },
  {
    id: "reolink-go-pt-ultra",
    name: "Reolink Go PT Ultra",
    reason: "4G battery camera. It is not compatible with Barn View. Use a PoE or wired Wi-Fi camera plus Starlink Mini or the GL-X2000 router.",
  },
  { id: "reolink-e1-basic", name: "Basic Reolink E1", reason: "The basic E1 cannot share a stall photo or live view with Barn View. Use E1 Pro or E1 Zoom." },
  { id: "tapo-battery", name: "Battery Tapo cameras", reason: "Battery Tapo models sleep and cannot stay on for overnight watch." },
];

export const SETUP_PATHS = [
  {
    id: "spare_phone",
    name: "Spare phone stall cam",
    cost: "Already owned phone or tablet",
    why: "Easiest start tonight. Mount a spare phone, upload JPEG frames, and turn on AI Watch.",
  },
  {
    id: "tapo_wifi",
    name: "Tapo C210 on barn Wi-Fi",
    cost: "$28.99 camera",
    why: "Lowest-cost dedicated camera when the stall already has Wi-Fi.",
  },
  {
    id: "poe_bridge",
    name: "Reolink PoE plus Barn Bridge",
    cost: "From $62.99 per camera",
    why: "Most reliable overnight watch. One cable for power and video, no cloud camera subscription.",
  },
  {
    id: "no_wifi",
    name: "Starlink Mini or GL-X2000 plus PoE cameras",
    cost: "Router or Starlink plus PoE cameras",
    why: "Remote barns stay online without battery 4G cameras.",
  },
] as const;

export function compatibleCameraCatalog() {
  return {
    compatible: COMPATIBLE_CAMERAS,
    cameras: COMPATIBLE_CAMERAS,
    incompatible: INCOMPATIBLE_CAMERAS,
    setupPaths: SETUP_PATHS,
    recommendedFirst: ["spare_phone", "tapo-c210", "reolink-rlc-520a"],
  };
}
