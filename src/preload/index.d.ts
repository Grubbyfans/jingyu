import type { JingyuApi } from '@shared/types'

declare global {
  interface Window {
    api: JingyuApi
  }
}

export {}
