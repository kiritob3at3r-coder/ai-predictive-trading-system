/**
 * pm2 definition for the engine. Task E starts it — C1 does not touch pm2.
 *   pm2 start /home/apts/engine/ecosystem.config.cjs
 */
module.exports = {
  apps: [{
    name: 'apts-engine',
    script: '/home/apts/engine/src/index.js',
    cwd: '/home/apts/engine',
    interpreter: 'node',
    exec_mode: 'fork',
    instances: 1,
    autorestart: true,
    max_restarts: 20,
    max_memory_restart: '700M',
    // shared box: never let the engine crowd out the indexer
    node_args: ['--max-old-space-size=512'],
    env: { NODE_ENV: 'production' },
    out_file: '/home/apts/engine/logs/engine.out.log',
    error_file: '/home/apts/engine/logs/engine.err.log',
    time: true,
  }],
};
