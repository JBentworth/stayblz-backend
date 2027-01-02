// Rollback target: the single fork-mode stayblz-api process used before blue/green.
// Start: pm2 start ecosystem.legacy.cjs
const { execSync } = require("child_process");

function gitCommit() {
  try {
    return execSync("git rev-parse HEAD", { cwd: __dirname }).toString().trim();
  } catch {
    return "local";
  }
}

module.exports = {
  apps: [
    {
      name: "stayblz-api",
      script: "dist/index.js",
      cwd: __dirname,
      exec_mode: "fork",
      instances: 1,
      max_memory_restart: "700M",
      time: true,
      kill_timeout: 8000,
      listen_timeout: 15000,
      env: {
        NODE_ENV: "production",
        PORT: "4000",
        STAYBLZ_JOB_LEASE: "off",
        RENDER_GIT_COMMIT: gitCommit(),
      },
    },
  ],
};
