import { access, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { newPassword } from './password.mjs';
try {
  let exists = false;
  try { await access('.dev.vars'); exists = true; } catch { /* New local installation. */ }
  if (exists) console.log('保留已有 .dev.vars 本地密码配置。');
  else {
    const password = await newPassword();
    const quote = ["'", '`', '"'].find(value => !password.includes(value) && (value !== '"' || !/\\[nr]/.test(password)));
    if (!quote) throw new Error('本地密码不能同时包含单引号、双引号和反引号。');
    await writeFile('.dev.vars', `PASSWORD=${quote}${password}${quote}\n`, { mode: 0o600, flag: 'wx' });
    console.log('本地密码配置已保存。');
  }
  const result = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'd1', 'migrations', 'apply', 'DB', '--local'], { stdio: 'inherit' });
  process.exitCode = result.status || 0;
  if (!result.status) console.log('准备好了。运行 npm run dev 打开本地剪贴板。');
} catch (error) { console.error(error.message); process.exitCode = 1; }
