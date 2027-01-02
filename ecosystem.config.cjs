// PM2 process config for the Stayblz API on EC2.
// Fork mode only. Never cluster: the box has about 903 MB RAM, and foaling jobs
// must run on exactly one process.
// Blue listens on 4000, green on 4001. Deploy starts only the idle color.
// Start one color:  pm2 start ecosystem.config.cjs --only stayblz-api-blue
const { execSync } = require("child_process");

function gitCommit() {
  try {
    return execSync("git rev-parse HEAD", { cwd: __dirname }).toString().trim();
  } catch {
    return "local";
  }
}

function apiApp(color, port) {
  return {
    name: `stayblz-api-${color}`,
    script: "dist/index.js",
    cwd: __dirname,
    exec_mode: "fork",
    instances: 1,
    max_memory_restart: "700M",
    time: true,
    // Long enough for in-flight requests and Barn Watch playlist polls to drain.
    kill_timeout: 22000,
    listen_timeout: 15000,
    env: {
      NODE_ENV: "production",
      PORT: String(port),
      STAYBLZ_COLOR: color,
      STAYBLZ_APP_NAME: `stayblz-api-${color}`,
      STAYBLZ_JOB_LEASE: "on",
      STAYBLZ_JOB_MODE: "active",
      RENDER_GIT_COMMIT: gitCommit(),
    },
  };
}

module.exports = {
  apps: [apiApp("blue", 4000), apiApp("green", 4001)],
};
