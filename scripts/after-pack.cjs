/* 清理 Electron 未保留语言的 locale.pak（electronLanguages 只处理外层空 lproj 目录） */
const fs = require('fs')
const path = require('path')

const KEEP_LANGS = new Set(['en', 'zh_CN', 'zh_TW'])

function trimLproj(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.lproj')) continue
    if (KEEP_LANGS.has(name.slice(0, -'.lproj'.length))) continue
    fs.rmSync(path.join(dir, name), { recursive: true, force: true })
  }
}

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return
  const appDir = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    'Contents'
  )
  trimLproj(path.join(appDir, 'Resources'))
  trimLproj(
    path.join(
      appDir,
      'Frameworks',
      'Electron Framework.framework',
      'Versions',
      'A',
      'Resources'
    )
  )
}
