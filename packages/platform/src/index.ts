/**
 * @zollify/platform - the host.
 *
 * Apps import this. Modules must not: their only permitted import from the
 * platform is @zollify/sdk.
 */

export { PlatformEventBus } from './events';
export {
  ContributionRegistry,
  qualifiedName,
  type OwnedRoute,
  type OwnedNavItem,
  type OwnedSettingsPanel,
  type OwnedSetupStep,
  type RouteSink,
} from './contributions';
export {
  moduleDbName,
  openModuleDb,
  closeModuleDb,
  deleteModuleDb,
  listZollifyDbs,
} from './module-db';
export {
  bundleKey,
  sha256Hex,
  getCached,
  putCached,
  verifyCached,
  evictModule,
  pruneOldVersions,
  listCached,
  type CachedBundle,
} from './module-cache';
export {
  ModuleLoader,
  StaticResolver,
  RemoteResolver,
  orderByDependencies,
  type ModuleDescriptor,
  type ModuleResolver,
  type LoadOutcome,
  type LoadStatus,
  type LoaderOptions,
} from './loader';
export { createModuleHost, type ModuleHost, type HostServices } from './sdk-host';
export {
  applyLogin,
  applyUser,
  setSandbox,
  updateProfile,
  clearSession,
  signOut,
  changePassword,
  authFetch,
  authDownload,
  deviceFetch,
  getDeviceAccount,
  activePersonId,
  refreshAccessToken,
  configureApiBase,
  getApiBase,
  getAccount,
  onAccountChange,
  currentAccount,
  isAuthenticated,
  resumeOffline,
  signedInOffline,
  withTimeout,
  type LoginResult,
} from './session';
export { createShellUi, toasts, pendingConfirm, shellConfirm, type Toast, type ConfirmRequest } from './shell-ui';
export { guardUnsyncedOnClose, leaveOnPurpose, shouldGuardLeave, resetLeaveGuard } from './leave-guard';
export { theme, setTheme, applyStoredTheme, type Theme } from './theme';
export * from './core';
export { isNative, getServerUrl, setServerUrl, saveFile, openFileSink, openDocument, openFileBlob, copyText, type FileSink } from './native';
export { nativeHeaders } from './session';
export { selfUpdates, currentAppVersion, checkForUpdate, downloadUpdate, installDownloadedUpdate, updateDownload, type UpdateCheck, type Flavor } from './updates';
export { notifyShellUpdateReady, checkAndQueueShellUpdate, announceShellUpdate, currentShellVersion, shellUpdaterStatus, checkShellUpdate, queueShellUpdate, shellUpdateQueued, reloadShellNow, type ShellUpdateCheck } from './shell-updates';
export {
  tillSettings,
  canLockTill,
  tillLocked,
  tillPeople,
  refreshTillPeople,
  addTillPerson,
  removeTillPerson,
  setOwnPin,
  unlockTill,
  lockTill,
  saveTillSettings,
  startTillLock,
  noteSale,
  pendingBadge,
  unlockWithBadge,
  switchByBadge,
  loadBadge,
  issueBadge,
  revokeBadge,
  type StaffBadge,
  type TillPerson,
  type TillSettings,
} from './till-lock';
