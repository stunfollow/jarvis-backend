// pm2 示例：远端只跑 lan-agent；本机额外跑 phone-gateway。
// 复制为 ecosystem.config.cjs 后按本机路径修改；不要提交真实 token。
module.exports = {
  apps: [
    {
      name: 'aw-lan-agent',
      cwd: '/path/to/jarvis-backend',
      script: 'bin/aw-lan-agent.js',
      args: '--config /Users/you/.jarvis-lan/config.json',
      autorestart: true,
      max_restarts: 20,
      restart_delay: 3000,
      time: true,
    },
    {
      name: 'aw-phone-gateway',
      cwd: '/path/to/jarvis-backend',
      script: 'bin/phone-gateway.mjs',
      autorestart: true,
      max_restarts: 20,
      restart_delay: 3000,
      time: true,
      env: {
        AW_DAEMON: 'http://127.0.0.1:3931',
        AW_PHONE_PORT: '3932',
        AW_PHONE_BIND: '127.0.0.1',
        AW_PHONE_TOKEN: 'replace-with-a-long-random-token',
        AW_PHONE_AGENT: 'jarvis',
        AW_PHONE_HOME: '/Users/you/.aw-phone',
      },
    },
  ],
};
