// services/server as the desktop app's hosting would start it: with what the hosting computer is
// called and where it is, taken from E2E_HOST_IDENTITY, to put in /config.json.
import { createHostIdentity, startServer } from '../../services/server/src/index.ts';

const identity = createHostIdentity();
if (!identity.set(JSON.parse(process.env.E2E_HOST_IDENTITY ?? 'null'))) throw new Error('E2E_HOST_IDENTITY is not a host identity');
await startServer(process.env, { hostIdentity: identity.get });
