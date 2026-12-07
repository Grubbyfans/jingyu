import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { vTip } from './directives/tooltip'
import './styles/tokens.css'
import './styles/base.css'

const app = createApp(App)
app.directive('tip', vTip)
app.use(createPinia()).mount('#app')
