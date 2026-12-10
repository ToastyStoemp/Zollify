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
  onSessionEnded,
  isRemovalAnswer,
  type SessionEnd,
  type LoginResult,
  startLocalAccount,
  resumeLocalAccount,
} from './session';
export { previewCustomerName, eraseCustomerName, salesCsvNaming, wipeLocalAccount } from './local-tools';
export { ERASED_LABEL } from './core/local-erasures';
/** "Move to a sync account" (move/index.ts), loaded when it is opened: nothing of it is in the start-up bundle. */
export const loadMove = () => import('./move');
export { moveCleanupOwed } from './move/state';
export type { MoveState, MoveCleanup } from './move/state';
export type { MoveProgress, MoveStep } from './move';
export type { MoveSession, MoveServer, SignInAnswer } from './move/session';
export { isLocalMode, localMode, localShopOutsideApp, LocalModeError, isLocalModeError, isLocalId, LOCAL_ID_PREFIX, DEFAULT_PUBLIC_HOST, localUpdateChecks, setLocalUpdateChecks, type LocalAccountRecord } from './local-mode';
export { secretsReady, secureStoreMode, getSecret, setSecret, flushSecrets, type SecureMode } from './secure-store';
export { backupNotice, startAutoBackups, stopAutoBackups, requestAutoBackup, loadAutoBackup, forgetAutoBackup } from './auto-backup/start';
export type { AutoBackupState, BackupReason, Reminder } from './auto-backup/schedule';
export type { OwnBackup } from './auto-backup/retention';
export type { Outcome as AutoBackupOutcome } from './auto-backup/runner';
export { wipeAccountFromDevice, installDeviceWipe, keptUnsynced, keptMessage, signOutQuestion, unsyncedCount, type WipeOutcome } from './device-wipe';
export { registerSignOutGuard, signOutWarnings, SIGN_OUT_GUARD_BUDGET_MS } from './core/sign-out-guards';
export { normaliseServerUrl, cleartextPermitted, isLocalHost, upgradeStoredServerUrl, storedServerUrlWarning, type ServerAddress } from './server-url';
export { createShellUi, toasts, pendingConfirm, shellConfirm, type Toast, type ConfirmRequest } from './shell-ui';
export { guardUnsyncedOnClose, leaveOnPurpose, shouldGuardLeave, resetLeaveGuard } from './leave-guard';
export { theme, setTheme, applyStoredTheme, type Theme } from './theme';
export * from './core';
export { isNative, getServerUrl, setServerUrl, saveFile, shareFile, openFileSink, openDocument, openFileBlob, copyText, clearSharedFiles, type FileSink } from './native';
export { nativeHeaders } from './session';
export { selfUpdates, currentAppVersion, checkForUpdate, downloadUpdate, installDownloadedUpdate, updateDownload, updateRefusal, deviceRefusal, type UpdateCheck, type Flavor } from './updates';
export { notifyShellUpdateReady, checkAndQueueShellUpdate, announceShellUpdate, currentShellVersion, shellUpdaterStatus, checkShellUpdate, queueShellUpdate, shellUpdateQueued, reloadShellNow, shellUpdateRefusal, type ShellUpdateCheck } from './shell-updates';
export { appUpdate, updateOffer, updateBanner, runUpdateCheck, installAppUpdate, reloadAppContent, snoozeUpdateNotice, watchUpdateNotice, refreshUpdateNotice, reconcileAfterAppUpdate, finishAppUpdate } from './app-updates';
export { planUpdates, compareBuildVersions, parseBuildVersion, contentCarriedBy, updateNoticeStep, type UpdatePlan, type ApkOffer } from './update-plan';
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
