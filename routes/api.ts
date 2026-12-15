import { route } from '@stacksjs/router'
import { handleDashboardApiRequest } from '../app/Dashboard/ApiHandler'

route.get('/health', req => handleDashboardApiRequest(req))
route.get('/tile-definitions', req => handleDashboardApiRequest(req))
route.get('/boards', req => handleDashboardApiRequest(req))
route.get('/boards/:slug', req => handleDashboardApiRequest(req))
route.patch('/boards/:slug', req => handleDashboardApiRequest(req))
route.get('/boards/:slug/stream', req => handleDashboardApiRequest(req))
route.post('/boards/:slug/refresh', req => handleDashboardApiRequest(req))
route.post('/boards/:slug/tiles/:key/refresh', req => handleDashboardApiRequest(req))
route.patch('/tiles/:id/position', req => handleDashboardApiRequest(req))
route.post('/tiles/:key/push', req => handleDashboardApiRequest(req))
route.post('/integrations', req => handleDashboardApiRequest(req))
route.post('/tv/pair/start', req => handleDashboardApiRequest(req))
route.get('/tv/pair/:code/status', req => handleDashboardApiRequest(req))
route.post('/tv/pair/:code/confirm', req => handleDashboardApiRequest(req))
