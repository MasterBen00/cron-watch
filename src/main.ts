import { createApp } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import './style.css'
import App from './App.vue'
import DashboardPage from './pages/DashboardPage.vue'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/demo', name: 'demo', component: () => import('./pages/DemoPage.vue') },
    { path: '/', name: 'checks', component: DashboardPage },
    {
      path: '/checks/:id(\\d+)',
      name: 'check',
      component: () => import('./pages/CheckPage.vue'),
      props: (r) => ({ id: Number(r.params.id) }),
    },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
  scrollBehavior: () => ({ top: 0 }),
})

router.afterEach((to) => {
  if (to.name !== 'check') document.title = 'Cron Watch'
})

const app = createApp(App).use(router)
void router.isReady().then(() => app.mount('#app'))
