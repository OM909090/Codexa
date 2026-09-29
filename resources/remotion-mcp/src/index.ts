// Remotion entry point — registers the composition catalog. This is the file the
// bundler (server.mjs) points at, and the Studio (`npm run studio`) opens.
import { registerRoot } from 'remotion'
import { RemotionRoot } from './Root'

registerRoot(RemotionRoot)
