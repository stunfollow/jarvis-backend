// pm2 示例：跑 aw-lan-agent Hub。
// 复制为 ecosystem.config.cjs 后按本机路径修改；不要提交真实 token。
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
