import { route } from '@stacksjs/router'
import { handleDashboardApiRequest } from '../Dashboard/ApiHandler'
import { openDashboardDb, seedDashboardDatabase } from '../Dashboard/Database'
import { startLocalAiCollectorLoop, startTileRefreshLoop } from '../Dashboard/RefreshScheduler'

// Ensure local SQLite DB & turnkey boards are ready on embedded macOS Agent boot.
const db = openDashboardDb()
seedDashboardDatabase(db)
startTileRefreshLoop(db)
startLocalAiCollectorLoop(db)

route.get('/api/health', req => handleDashboardApiRequest(req))
route.get('/api/tile-definitions', req => handleDashboardApiRequest(req))
route.get('/api/boards', req => handleDashboardApiRequest(req))
route.post('/api/boards', req => handleDashboardApiRequest(req))
route.get('/api/boards/:slug', req => handleDashboardApiRequest(req))
route.patch('/api/boards/:slug', req => handleDashboardApiRequest(req))
route.get('/api/boards/:slug/stream', req => handleDashboardApiRequest(req))
route.post('/api/boards/:slug/refresh', req => handleDashboardApiRequest(req))
route.post('/api/boards/:slug/tiles', req => handleDashboardApiRequest(req))
route.post('/api/boards/:slug/tiles/:key/refresh', req => handleDashboardApiRequest(req))
route.patch('/api/tiles/:id/position', req => handleDashboardApiRequest(req))
route.delete('/api/tiles/:id', req => handleDashboardApiRequest(req))
route.post('/api/tiles/:key/push', req => handleDashboardApiRequest(req))
route.get('/api/integrations', req => handleDashboardApiRequest(req))
route.post('/api/integrations', req => handleDashboardApiRequest(req))
route.delete('/api/integrations/:id', req => handleDashboardApiRequest(req))
route.post('/api/integrations/:id/test', req => handleDashboardApiRequest(req))
route.post('/api/tv/pair/start', req => handleDashboardApiRequest(req))
route.get('/api/tv/pair/:code/status', req => handleDashboardApiRequest(req))
route.post('/api/tv/pair/:code/confirm', req => handleDashboardApiRequest(req))

// Team Members, AI Provider Accounts & Live Leaderboard
route.get('/api/team-members', req => handleDashboardApiRequest(req))
route.post('/api/team-members', req => handleDashboardApiRequest(req))
route.patch('/api/team-members/:id', req => handleDashboardApiRequest(req))
route.delete('/api/team-members/:id', req => handleDashboardApiRequest(req))
route.get('/api/ai-providers', req => handleDashboardApiRequest(req))
route.get('/api/ai-accounts', req => handleDashboardApiRequest(req))
route.post('/api/ai-accounts', req => handleDashboardApiRequest(req))
route.patch('/api/ai-accounts/:id', req => handleDashboardApiRequest(req))
route.delete('/api/ai-accounts/:id', req => handleDashboardApiRequest(req))
route.post('/api/ai-accounts/:id/test', req => handleDashboardApiRequest(req))
route.post('/api/ai-accounts/:id/sync', req => handleDashboardApiRequest(req))
route.post('/api/ai-accounts/:id/rotate-token', req => handleDashboardApiRequest(req))
route.post('/api/ai-accounts/:id/usage', req => handleDashboardApiRequest(req))
route.get('/api/ai-leaderboard', req => handleDashboardApiRequest(req))
route.post('/api/ai-leaderboard/sync', req => handleDashboardApiRequest(req))
