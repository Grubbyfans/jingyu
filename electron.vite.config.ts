import { cpSync, existsSync, mkdirSync } from 'fs'
import { join, resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

/* pdf.js 运行时资源由 node_modules 复制到 renderer public，确保开发与打包一致 */
function copyPdfAssets(): void {
  const source = resolve('node_modules/pdfjs-dist')
  const target = resolve('src/renderer/public/pdfjs')
  if (!existsSync(source)) return
  mkdirSync(target, { recursive: true })
  for (const name of ['cmaps', 'standard_fonts']) {
    const from = join(source, name)
    if (!existsSync(from)) continue
    cpSync(from, join(target, name), { recursive: true, force: true })
  }
}

copyPdfAssets()

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          reflowWorker: resolve('src/main/reflow/worker.ts'),
          ocrWorker: resolve('src/main/reflow/ocrWorker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts'),
          render: resolve('src/preload/render.ts')
        }
      }
    }
  },
  renderer: {
    root: resolve('src/renderer'),
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [vue()],
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html'),
          render: resolve('src/renderer/render.html')
        }
      }
    }
  }
})
