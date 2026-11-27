// 从已安装的 DSH 前端产物里提取浏览器测试用的 vendor/frontend 包。
// 用法：node tools/extract-browser-deps.cjs [DSH 安装目录] [输出目录]
//   DSH 安装目录默认为环境变量 DSH_ROOT，或用 --dsh-root 指定。
//   输出目录默认是 <本仓库>/verification/runtime。
const fs = require('node:fs');
const path = require('node:path');

const dshRoot = process.argv[2] || process.env.DSH_ROOT;
const out = path.resolve(process.argv[3] || path.join(__dirname, '..', 'verification', 'runtime'));
if (!dshRoot) {
  console.error('用法：node tools/extract-browser-deps.cjs <DSH 安装目录> [输出目录]');
  process.exit(1);
}
const assets = path.join(dshRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist', 'assets');
if (!fs.existsSync(assets)) {
  console.error('找不到前端产物目录：' + assets);
  process.exit(1);
}

// 打包文件名带内容哈希，按前缀挑最新一个，换 DSH 版本也不用改脚本。
const pick = (prefix) => fs.readdirSync(assets).filter((f) => f.startsWith(prefix) && f.endsWith('.js')).sort().pop();
const plans = [['vendor-', 'vendor.js'], ['index-', 'frontend.js']];
fs.mkdirSync(out, { recursive: true });
for (const [prefix, target] of plans) {
  const src = pick(prefix);
  if (!src) {
    console.error('缺少 ' + prefix + '*.js：' + assets);
    process.exit(1);
  }
  fs.copyFileSync(path.join(assets, src), path.join(out, target));
  console.log(src + ' -> ' + path.join(out, target));
}
