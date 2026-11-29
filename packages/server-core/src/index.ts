/**
 * @zollify/server-core - the gateway and everything a deployment composes.
 */
// Side-effect import: installs the Fastify decorator typings every consumer
// needs, including apps that compile these sources directly.
import './fastify-augment';

export { buildGateway, type GatewayOptions } from './app';
export { openDb, bumpMetric, touchDevice, type MetricField } from './db';
export {
  authenticate,
  authenticateApiOrJwt,
  authenticateApiWrite,
  registerAuthRoutes,
  seedOwner,
  parseAllowedEvents,
  parseProfile,
  type JwtClaims,
} from './auth';
export {
  migrateEntitlements,
  listForAccount,
  enabledIds,
  isEnabled,
  setEnabled,
  seedDefaults,
  type AccountModule,
} from './modules/entitlements';
export {
  loadModuleStore,
  toDescriptor,
  type PublishedModule,
  type ModuleManifestFile,
} from './modules/registry';
export {
  mountServerModules,
  mountPublicModules,
  type PublicModuleContext,
  type ServerModule,
  type ModuleContext,
  type ModuleServices,
  type RequestIdentity,
  type Role,
} from './modules/mount';
export { erased, withUser, userLinkedTables, removeUserRows, accountRows, actionFor, collectAccountData, dayToMs, isExported, keptAsBooks, redactedOf, withoutCredentials, type AccountData, type AccountTable, type BooksCsv, type BooksRecords, type ExportRule, type ExportView, type FileColumn, type ServerTable, type DataAction, type Retain, type ErasureMode, type UserAction, type UserLink } from './account-data';
export { exportFileName, safePathPart, CORE_ACCOUNT_FILES, type AccountFiles } from './account-files';
export { writeAccountExport, exportFileNameFor, EXPORT_SCHEMA_VERSION, type ExportRequest, type ExportSummary } from './account-export';
export { retentionVerdict, retentionMessage, type RetentionVerdict, type RetentionReason } from './account-retention';
export { fingerprintOf, type Fingerprint } from './account-rows';
export { accountFootprint, allTables, columnsOf, dataFiles, misfiledServerTables, needlesOf, seedEveryAccountTable, undeclaredTables, type AccountNeedles, type SeedIdentity } from './account-audit';
export { audit, listAudit, pruneAudit, summariseIp, AUDIT_ACTIONS, AUDIT_RETENTION_MS, type AuditAction, type AuditEntry, type AuditRow } from './audit-log';
export { registerModuleRoutes } from './routes/modules';
export { appendOps, type ServerOpInput } from './routes/sync';
export {
  redactSaleLines,
  redactionLog,
  runLinkCleanup,
  linkCleanupStep,
  ANY_RECORD,
  LINK_CLEANUP_SPAN,
  REDACT_OP_TYPE,
  type LinkCleanup,
  type RedactionInput,
  type RedactionResult,
  type RedactionTarget,
} from './redaction';
export { createMailer, isPlainEmail, type Mailer, type MailMessage } from './mailer';
export { createNotifier, type Notify, type NotificationInput } from './notifications';
export { createProblems, sanitizeText, reasonOf, decideReport, type Problems, type Problem, type ProblemInput, type ModuleProblems, type Severity } from './problems';
export { checkDeployStatus, parseDeployStatus, type DeployStatus } from './deploy-status';
export { reportProblem, resolveProblem } from './modules/mount';
export { createWebhooks, saleMessage, webhookTargetProblem, type Webhooks, type ReportContributor } from './webhooks';
export { registerRefreshCookie, REFRESH_COOKIE, type RefreshCookieOptions } from './refresh-cookie';
export { loadDotEnv } from './env';
export { issueChallenge, verifyChallenge, type ChallengePurpose } from './captcha';
export { makeSecretBox, type SecretBox } from './secretbox';
export { registerStatic, type StaticOptions } from './static';
export { reduceEvents, reduceProducts, reduceDiscounts, reduceStock, reduceTransactions, reduceMerges, type ReducibleOp } from './reduce';
export {
  uploadConfig,
  decodeUpload,
  sendRefusal,
  storageUsed,
  checkQuota,
  addStorageSource,
  downloadHeaders,
  registerUploadErrors,
  type UploadConfig,
  type DecodedUpload,
} from './upload-limits';
export { runAutoEvents } from './auto-events';
export { isSandbox, sameWorld, testMail } from './sandbox';
