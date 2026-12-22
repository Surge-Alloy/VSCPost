const {spawnSync} = require('node:child_process');
const result = spawnSync(process.execPath, ['scripts/test-host.cjs'], {
  stdio: 'inherit', env: {...process.env, VSCPOST_FILE_TEST: '1'}
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
