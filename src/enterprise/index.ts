/**
 * Enterprise layer integration. Off unless an organization's server URL is set
 * (see src/electron/main.ts); with it off, nothing here runs.
 */
export { Enterprise, STRUCTURER_FEATURE, type EnterpriseOptions, type EnterpriseStatus } from './enterprise.js';
export { guardAdapter, type SessionGate, type SessionRecord } from './guarded-adapter.js';
export { describeSession, normalizeRemote, repoId, permissionLevel } from './session-request.js';
export type { StateStorage, StoredState } from '@enterprise-layer/sdk';
