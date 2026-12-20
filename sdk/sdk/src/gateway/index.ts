/** Public Gateway request and authentication API for plugin packages. */
export { gatewayApiFetch, GatewayApiError, type GatewayRequestTarget, type GatewayCredentialKind } from './api-client.js';
export { AuthSessionOwner, AuthSessionVerificationError } from './auth-session.js';
export { CredentialsManager } from './credentials.js';
export { SessionManager } from './session.js';
export { TokensManager, tokensFilePath, saveToken, loadToken, deleteToken, listTokens } from './tokens.js';
export { readGatewaySuccessData, decodeGatewayFailure, withGatewayUrl } from './result.js';
export { normalizeGatewayOrigin, credentialMatchesGatewayOrigin, authRequiredForGateway } from './auth-origin.js';
export { SavedAuthFileError, savedAuthFileErrorEnvelope, writeSavedAuthFile } from './saved-auth-file.js';
export { isGatewayConnectionFailure } from './connection-errors.js';
export type {
  GatewayCredentials,
  SessionCredentials,
  ApiTokenEntry,
  ApiTokenMetadata,
  GatewayClientConfig,
  GatewayExecuteRequest,
  GatewayProjectCommandRequest,
  IGatewayClient,
  ICredentialsManager,
  ISessionManager,
  ITokensManager,
} from './types.js';
