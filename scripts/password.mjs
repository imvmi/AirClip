import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

export async function promptPassword(label = '设置空间密码（至少 12 位，输入不显示）: ') {
  if (!process.stdin.isTTY) throw new Error('请在交互式终端运行此命令。');
  process.stdout.write(label);
  process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let password = '';
    function finish() { process.stdin.setRawMode(false); process.stdin.pause(); process.stdin.off('data', onData); process.stdout.write('\n'); }
    function onData(chunk) {
      for (const character of chunk) {
        if (character === '\u0003') { finish(); reject(new Error('已取消')); return; }
        if (character === '\r' || character === '\n') { finish(); resolve(password); return; }
        if (character === '\u007f' || character === '\b') password = [...password].slice(0, -1).join('');
        else if (character >= ' ') password += character;
      }
    }
    process.stdin.on('data', onData);
  });
}
export async function newPassword() {
  const password = await promptPassword();
  if (password.length < 12 || password.length > 1024) throw new Error('密码长度须为 12–1024 位。');
  if (password !== await promptPassword('再次输入密码: ')) throw new Error('两次密码不一致。');
  return password;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const password = await newPassword();
    const child = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'secret', 'put', 'PASSWORD', ...process.argv.slice(2)], { stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.end(password);
    child.on('error', error => { console.error(error.message); process.exitCode = 1; });
    child.on('exit', code => { process.exitCode = code || 0; });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
