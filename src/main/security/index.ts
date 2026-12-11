/**
 * SECURITY domain barrel. The composition root and other domains import from
 * here rather than reaching into individual files.
 */
export { PathValidator } from './PathValidator'
export { InputSanitizer } from './InputSanitizer'
export { RateLimiter } from './RateLimiter'
export { McpCommandValidator, type McpValidationResult } from './McpCommandValidator'
export { IpcGuard, estimatePayloadBytes } from './IpcGuard'
export {
  assertTrustedIpcSender,
  configureTrustedSenderEntries,
  configureTrustedSenderMode,
  isTrustedSenderUrl,
  trustedRendererEntries
} from './IpcSenderGuard'
export {
  canonicalEntryUrl,
  isExactTrustedRendererUrl,
  rendererEntryUrlsForDev
} from './RendererEntryTrust'
export {
  ISLAND_INVOKE_CHANNELS,
  assertIpcWindowAuthorized,
  resolveIpcWindowRole,
  type IpcWindowRole,
  type RegisteredWindows
} from './IpcWindowPolicy'
export {
  ALLOWED_PERMISSIONS,
  DENIED_PERMISSIONS,
  decideAppPermission,
  type PermissionDecisionInput
} from './PermissionPolicy'
export { scrubSecretEnv, isSecretEnvKey, redactSecretsInText } from './EnvScrubber'
export { SecurityGateway } from './SecurityGateway'
export {
  safeFetch,
  safeFetchBinary,
  assertPublicHost,
  SafeFetchError,
  type SafeFetchOptions,
  type SafeFetchResult,
  type SafeFetchBinaryResult
} from './SafeFetch'
export {
  sanitizeIpcErrorMessage,
  validateSafeSearchRegex,
  compileSafeSearchRegex,
  compileSearchGlobs,
  type CompiledGlob
} from './ipcErrorSanitizer'
