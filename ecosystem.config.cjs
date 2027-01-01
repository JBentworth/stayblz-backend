// PM2 process config for the Stayblz API on EC2.
// Start:  pm2 start ecosystem.config.cjs
// Deploy: pm2 reload ecosystem.config.cjs --update-env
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
      cwd: __dirname,            // so loadEnv finds ./.env
      exec_mode: "fork",
      instances: 1,              // keep at 1: scheduled jobs run in-process
      max_memory_restart: "700M",
      time: true,                // timestamps in pm2 logs
      // Fork mode cannot roll a second instance. Give the old process time to
      // finish in-flight requests, and wait until the new process is listening.
      kill_timeout: 8000,
      listen_timeout: 15000,
      wait_ready: true,
      env: {
        NODE_ENV: "production",
        RENDER_GIT_COMMIT: gitCommit(),
      },
    },
  ],
};
