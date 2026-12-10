/** Core's shared domain - the catalogue, sales events and the sync outbox. */
export { registerLineDescriber, refreshLineDetails, lineDetailOf, lineDetails, forgetLineDetails } from './line-details';
export { openCoreDb, closeCoreDb, deleteCoreDb, coreDbName, type CoreDb, type OutboxOp, type SettingRow, type ImageRec } from './db';
export {
  loadCatalog,
  catalogLoaded,
  allProducts,
  forSaleProducts,
  getProduct,
  visibleProductsFor,
  upsertProduct,
  deleteProduct,
  replaceCatalog,
  resetCatalogCache,
} from './catalog';
export {
  loadSalesEvents,
  visibleEvents,
  activeEvent,
  activeEventId,
  getSalesEvent,
  allSalesEvents,
  setActiveEvent,
  upsertSalesEvent,
  deleteSalesEvent,
  replaceSalesEvents,
  stockForEvent,
  setStock,
  resetSalesEventCache,
  eventPricing,
  copyEventPricing,
  testEvent,
  isTestEvent,
  type EventPricing,
} from './sales-events';
export { testState, startTestMode, stopTestMode, clearTestData, ensureTestEvent } from './test-mode';
export { fillSampleCatalogue, SAMPLE_PRODUCTS } from './sample-catalogue';
export { sellLockSettings, loadSellLockSettings, setSellLockSettings, sellLockFor, sellLocked, canForceSell, forceSell } from './sell-lock';
export { autoEventSettings, loadAutoEventSettings, setAutoEventSettings, runAutoEvents, startAutoEvents, stopAutoEvents } from './auto-events';
export {
  queueOp,
  unsyncedOps,
  markSynced,
  refreshPendingCount,
  pruneSynced,
  pruneOutboxInBackground,
  pendingCount,
  type PendingOp,
} from './outbox';
export { toPlain } from './plain';
export { deviceId, deviceName, setDeviceName, deviceFlavor, resetDeviceCache } from './device';
export {
  syncNow,
  startAutoSync,
  stopAutoSync,
  syncState,
  lastSyncAt,
  lastSyncError,
  syncProgress,
  refusedSales,
  loadRefusedSales,
  dismissRefusedSales,
  type RefusedSale,
  type SyncState,
  type SyncResult,
} from './sync';
export {
  loadTransactions,
  transactionsLoaded,
  recentTransactions,
  testTransactions,
  stockTransactions,
  transactionsOfEvent,
  getTransaction,
  recordSale,
  revertTransaction,
  replaceTransactions,
  saleToTransaction,
  totalsFor,
  resetTransactionCache,
  type SalesTotals,
} from './transactions';
export {
  BACKUP_VERSION,
  createBackup,
  createBackupZip,
  readBackupFile,
  type LoadedBackup,
  inspectBackup,
  restoreBackup,
  backupFilename,
  RestoreError,
  type ZollifyBackup,
  type BackupSummary,
  type RestoreResult,
  wipeAccountData,
} from './backup';
export type { ModulePartEntry, ModuleRestoreReport } from './module-backup';
export { accountExportsMade, accountRetention, downloadAccountExport, retentionRefusal, type RetentionVerdict } from './account-export';
export {
  loadDiscounts,
  discountsLoaded,
  allDiscounts,
  activeDiscounts,
  getDiscount,
  upsertDiscount,
  deleteDiscount,
  replaceDiscounts,
  resetDiscountCache,
} from './discounts';
export {
  processImageFile,
  saveProductImage,
  importProductImage,
  deleteImage,
  imageUrl,
  blobToBase64,
  base64ToBlob,
} from './images';
export {
  setEventNotes,
  addEventFile,
  removeEventFile,
  removeAllEventFiles,
  eventFileBlob,
  eventFileCached,
  retryEventFileUploads,
} from './event-files';
export { setEventBoothLayout, copyEventBoothLayout, importEventBoothLayout, getConfiguratorUrl, setConfiguratorUrl } from './booth-layout';
export { transactionsToCsv, csvFilename } from './csv';
export {
  loadInventory,
  inventoryLoaded,
  stockKey,
  onHandFor,
  remainingFor,
  claimFor,
  claimsForEvent,
  unsoldFrom,
  claimUnsoldFrom,
  type UnsoldRow,
  setOnHand,
  setClaim,
  clearClaim,
  replaceInventory,
  replaceClaims,
  soldAt,
  soldTotal,
  claimedTotal,
  heldTotal,
  inStockFor,
  countedAt,
  eventIsOver,
  freeFor,
  heldFor,
  availabilityFor,
  inventoryRows,
  resetInventoryCache,
  type Availability,
  type InventoryRow,
} from './inventory';
export {
  editionsOf,
  createNextEdition,
  linkToSeries,
  unlinkFromSeries,
  setEditionLabel,
  planEditionsFor,
  prepPlanFor,
  grantsFor,
  applyPrepPlan,
  type NextEditionInput,
  type PlannerRow,
} from './editions';
export { productSales, salesBase, salesInBase, refreshSalesRates } from './product-sales';
export * from './exchange-rate';
export { mergeProducts, materializeMerge } from './merge';
export { notifications, unreadNotifications, urgentNotifications, anyUnreadNotifications, loadNotifications, markNotificationsRead, notifyKinds, setNotifyKinds, systemNotificationState, testNotification, startPush } from './notifications';
export { startRealtime, stopRealtime, setDisplaySubscribed, sendDisplayCart, sendPaymentMessage, onPaymentMessage, displayCarts, realtimeConnected, type DisplayCartSnapshot, type PaymentMessage } from './realtime';
export { installDiagnostics, logDiagnostic, diagnosticLogText, sendDiagnosticLog } from './diagnostics';
export { getSyncedSetting, setSyncedSetting, listSyncedSettings } from './synced-settings';
export { tagGroups, loadTagGroups, saveTagGroups, renameTags, applyTagProposals } from './tags';
export { afterSalePrefs, loadAfterSalePrefs, setAfterSalePrefs, receiptUrlFor, publicUrlFor, type AfterSalePrefs } from './after-sale';
export {
  addDisplayVideos,
  DIM_MAX_PCT,
  dimLayer,
  displayVideoBlob,
  displayVideoPrefs,
  listDisplayVideos,
  loadDisplayVideoPrefs,
  moveDisplayVideo,
  removeDisplayVideo,
  requestPersistentStorage,
  setDisplayVideoPrefs,
  storageEstimate,
  type DisplayVideoInfo,
  type DisplayVideoMode,
  type DisplayVideoPrefs,
} from './display-videos';
