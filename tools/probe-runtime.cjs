// 探查已安装 DSH 的客户端包结构，并把需要的 client/lib 产物复制到 verification/runtime。
// 用法：node tools/probe-runtime.cjs [DSH 安装目录] [输出目录]
const fs = require('node:fs');
const path = require('node:path');

const dshRoot = process.argv[2] || process.env.DSH_ROOT;
const out = path.resolve(process.argv[3] || path.join(__dirname, '..', 'verification', 'runtime'));
const base = dshRoot && path.join(dshRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai');
if (!base || !fs.existsSync(base)) {
  console.error('用法：node tools/probe-runtime.cjs <DSH 安装目录> [输出目录]');
  process.exit(1);
}
fs.mkdirSync(out, { recursive: true });

for (const n of ['dsh-client-modules', 'dsh-web-frontend', 'dsh-client-ui-conversation', 'dsh-client-ui-chat']) {
  const p = path.join(base, n);
  if (!fs.existsSync(p)) {
    console.log(n, '(未安装)');
    continue;
  }
  console.log(n, fs.readdirSync(p));
  const f = path.join(p, 'lib', 'client.js');
  if (fs.existsSync(f)) fs.copyFileSync(f, path.join(out, n + '.js'));
}
for (const f of ['dsh-client-modules/package.json', 'dsh-web-frontend/package.json']) {
  console.log(f, fs.readFileSync(path.join(base, f), 'utf8').slice(0, 2000));
}
const dist = path.join(base, 'dsh-web-frontend', 'dist');
console.log('dist', fs.readdirSync(dist));
const assets = path.join(dist, 'assets');
if (fs.existsSync(assets)) console.log('assets', fs.readdirSync(assets));
