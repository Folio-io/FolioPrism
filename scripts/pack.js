'use strict';

/**
 * 打包桌面应用（默认 Windows x64，亦支持 --platform=darwin|linux 与 --arch=x64|arm64）。
 *
 *   npm run dist
 *   node scripts/pack.js --platform=darwin --arch=arm64
 *   node scripts/pack.js --platform=linux --arch=x64
 *
 * 产物：dist/FolioPrism-<platform>-<arch>/ —— 目标机器不需要装 Node.js，也不需要 npm install。
 */

const fs = require('node:fs');
const path = require('node:path');
const { packager } = require('@electron/packager');

const ROOT = path.join(__dirname, '..');
const APP_NAME = 'FolioPrism';
const SUPPORTED_PLATFORMS = new Set(['win32', 'darwin', 'linux']);
const SUPPORTED_ARCHS = new Set(['x64', 'arm64']);

/**
 * 白名单：只放行运行时真正需要的东西。
 *
 * @param {string} relPath 相对仓库根的路径（Windows 下已统一为 / 分隔）
 * @returns {boolean} true 表示忽略（不打包）
 */
function shouldIgnore(relPath) {
  if (!relPath || relPath === '/') return false;
  // 根目录只保留这些文件；其余（.github、docs、scripts、test、installer、assets、
  // README、start.bat……）一律不进包
  const ROOT_ALLOW = ['/package.json', '/src', '/build'];
  const first = '/' + relPath.split('/').filter(Boolean)[0];
  if (!ROOT_ALLOW.includes(first)) return true;

  // src/ 下只排除开发期目录与 Python 字节码缓存
  if (first === '/src') {
    if (/^\/src\/(test|docs)(\/|$)/.test(relPath)) return true;
    if (/(^|\/)__pycache__(\/|$)/.test(relPath) || /\.pyc$/i.test(relPath)) return true;
    return false;
  }
  return false;
}

/** 解析命令行 --platform=... 与 --arch=... 参数 */
function parsePackArgs(argv) {
  let platform = 'win32';
  let arch = 'x64';
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i++) {
    const a = String(list[i] || '').trim();
    if (a.startsWith('--platform=')) {
      platform = a.slice('--platform='.length).trim();
    } else if (a === '--platform' && list[i + 1]) {
      platform = String(list[++i]).trim();
    } else if (a.startsWith('--arch=')) {
      arch = a.slice('--arch='.length).trim();
    } else if (a === '--arch' && list[i + 1]) {
      arch = String(list[++i]).trim();
    }
  }
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new Error('Unsupported platform: ' + platform);
  }
  if (!SUPPORTED_ARCHS.has(arch)) {
    throw new Error('Unsupported arch: ' + arch);
  }
  return { platform, arch };
}

/** 按目标平台生成 @electron/packager 配置 */
function buildPackOptions(opts) {
  const o = opts || {};
  const platform = o.platform || 'win32';
  const arch = o.arch || 'x64';
  const rootDir = o.rootDir || ROOT;
  const appVersion = o.appVersion || require(path.join(rootDir, 'package.json')).version;

  const packOpts = {
    dir: rootDir,
    out: path.join(rootDir, 'dist'),
    name: APP_NAME,
    appVersion,
    platform,
    arch,
    // 内网/断网时用本地 electron zip 目录打包（见 README 的打包说明）
    electronZipDir: process.env.ELECTRON_ZIP_DIR || undefined,
    overwrite: true,
    asar: true,
    prune: false,
    ignore: shouldIgnore,
  };

  if (platform === 'win32') {
    const ico = path.join(rootDir, 'build', 'icon.ico');
    if (fs.existsSync(ico)) packOpts.icon = ico;
    packOpts.win32metadata = {
      CompanyName: 'FolioPrism',
      FileDescription: 'FolioPrism 棱阅 · 本地多媒体文档与双语阅读工作台',
      ProductName: APP_NAME,
      InternalName: APP_NAME,
      OriginalFilename: APP_NAME + '.exe',
    };
  } else if (platform === 'darwin') {
    const icns = path.join(rootDir, 'build', 'icon.icns');
    if (fs.existsSync(icns)) packOpts.icon = icns;
    packOpts.appBundleId = 'com.folioprism.app';
    packOpts.appCategoryType = 'public.app-category.productivity';
  } else if (platform === 'linux') {
    const png = path.join(rootDir, 'build', 'icon.png');
    if (fs.existsSync(png)) packOpts.icon = png;
  }

  return packOpts;
}

if (require.main === module) {
  const args = parsePackArgs(process.argv.slice(2));
  const options = buildPackOptions(args);
  packager(options)
    .then((paths) => {
      console.log('\n打包完成，产物目录：');
      paths.forEach((p) => console.log('  ' + p));
      if (args.platform === 'win32') {
        console.log('\n把整个目录拷走，双击里面的 ' + APP_NAME + '.exe 即可运行。');
      } else if (args.platform === 'darwin') {
        console.log('\n可将产物目录中的 ' + APP_NAME + '.app 拖入「应用程序」或封装为 .dmg。');
      }
    })
    .catch((e) => {
      console.error('打包失败：', (e && e.stack) || e);
      process.exit(1);
    });
}

module.exports = {
  shouldIgnore,
  parsePackArgs,
  buildPackOptions,
};
