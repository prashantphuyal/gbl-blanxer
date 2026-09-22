// pm2 process definition. Start once with `pm2 start ecosystem.config.cjs && pm2 save`; redeploys use `pm2 restart gbl-api`.
module.exports = {
  apps: [{
    name: 'gbl-api',
    script: 'server.mjs',
    cwd: __dirname,
    interpreter: 'node',
    env: { NODE_ENV: 'production', PORT: 4110, HOST: '127.0.0.1' },
    max_memory_restart: '300M',
    time: true,
  }],
};
