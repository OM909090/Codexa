// Remotion CONFIG — read by the `remotion` CLI / Studio only (the render path in
// server.mjs uses the @remotion/renderer Node API and passes options explicitly,
// so it does NOT depend on this file). Kept minimal + safe for the bundled trial.
import { Config } from '@remotion/cli/config'

Config.setVideoImageFormat('jpeg')
Config.setConcurrency(2)
Config.setChromiumOpenGlRenderer('angle')
