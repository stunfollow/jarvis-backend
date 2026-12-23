// pm2 example: runs the aw-lan-agent Hub.
// Copy to ecosystem.config.cjs and adjust paths for your machine; do not commit real tokens.
module.exports = {
  apps: [
    {
      name: 'aw-lan-agent',
      cwd: '/path/to/jarvis-backend',
      script: 'bin/aw-lan-agent.js',
      args: '--config /Users/you/.jarvis-local/config.json',
      autorestart: true,
      max_restarts: 20,
      restart_delay: 3000,
      time: true,
    },
  ],
};
