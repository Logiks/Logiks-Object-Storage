// PM2 configuration: pm2 start ecosystem.config.cjs
// Run exactly one instance: the database, rate limits and updates assume it.
module.exports = {
  apps: [{
    name: 'logiks-object-storage',
    script: 'src/server.js',
    cwd: __dirname,
    instances: 1,
    exec_mode: 'fork',
    watch: false,
    autorestart: true,
    restart_delay: 2000,
    kill_timeout: 10000,
    max_memory_restart: '1024M',
    env: { NODE_ENV: 'production' }
  }]
};
