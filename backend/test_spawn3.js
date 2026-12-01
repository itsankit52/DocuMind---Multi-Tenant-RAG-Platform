const { spawnSync } = require('child_process');
const child = spawnSync(process.execPath, ['-e', 'console.log(42)'], { encoding: 'utf8', timeout: 5000 });
console.log('status:', child.status, 'stdout:', child.stdout, 'err:', child.error ? child.error.message : 'none');
