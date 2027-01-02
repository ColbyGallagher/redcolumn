import { hostBridge } from '../hosting/bridge';
import { olderSharing } from './olderSharing';

let found: ReturnType<typeof olderSharing> | null = null;

/** As found when the app opened: a panel does not vanish while somebody is in it. */
export const olderSharingHere = () => (found ??= olderSharing(!!hostBridge()));
