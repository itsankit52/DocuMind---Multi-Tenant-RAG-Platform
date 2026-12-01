const { spawnSync } = require('child_process');
const childEnv = { NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET, JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET };
const script = "console.log('start'); const e = require('./src/config/env'); console.log('done');";
const child = spawnSync(process.execPath, ['-e', script], { cwd: '.', env: childEnv, encoding: 'utf8', timeout: 10000 });
console.log('status:', child.status, 'err:', child.error ? child.error.message : 'none');
console.log('stdout:', child.stdout);
console.log('stderr_first300:', (child.stderr||'').substring(0,300));
