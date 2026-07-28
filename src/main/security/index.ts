/**
 * SECURITY domain barrel. The composition root and other domains import from
 * here rather than reaching into individual files.
 */
export { PathValidator } from './PathValidator'
export { InputSanitizer } from './InputSanitizer'
export { RateLimiter } from './RateLimiter'
export { McpCommandValidator, type McpValidationResult } from './McpCommandValidator'
export { IpcGuard, estimatePayloadBytes } from './IpcGuard'
export { assertTrustedIpcSender, isTrustedSenderUrl } from './IpcSenderGuard'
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
