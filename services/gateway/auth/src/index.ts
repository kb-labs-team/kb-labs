// Machine-token flow (existing).
export { AuthService } from './service.js';
export {
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
  verifyRefreshTokenKind,
  // User-token flow (ADR-0020, Phase 1.13).
  signUserAccessToken,
  signUserRefreshToken,
  verifyUserAccessToken,
  verifyUserRefreshToken,
  KB_JWT_ISSUER,
} from './jwt.js';
export type {
  JwtConfig,
  TokenVerification,
  UserAccessPayload,
  UserRefreshPayload,
  SignUserTokenOptions,
  AccessTokenSurface,
  RefreshTokenKind,
} from './jwt.js';
export {
  saveClient,
  getClient,
  getClientByHostId,
  getClientByHandle,
  isHandleTaken,
  verifyClientSecret,
  buildClientRecord,
  saveRefreshToken,
  consumeRefreshToken,
  savePublicKey,
  getPublicKey,
  generateClientId,
  generateClientSecret,
  generateHostId,
} from './store.js';
export type { ClientRecord } from './store.js';

// User-auth flow (ADR-0020 Phase 1.1–1.15 + ADR-0063 extensions).
export {
  UsersStore,
  canonicalizeEmail,
  canonicalizeUsername,
  disableUserAtomically,
  deleteUserAtomically,
} from './users-store.js';
export type {
  User,
  UserStatus,
  CreateUserInput,
  AtomicUserRevocationOptions,
  AtomicUserRevocationResult,
} from './users-store.js';
export { CredentialsStore } from './credentials-store.js';
export type { Credential, SetCredentialInput } from './credentials-store.js';
export { MembershipsStore } from './memberships-store.js';
export type { Membership, GroupId, AddMembershipInput } from './memberships-store.js';
export {
  InvitesStore,
  INVITE_AUTH_MODES,
  isValidInviteAuthMode,
  assertInviteEligibleForMode,
  normalizeInviteRoles,
  orgInviteSnapshotKey,
  projectInviteSnapshotKey,
  buildInvitePermissionSnapshot,
  assertInviteSnapshotValid,
} from './invites-store.js';
export type {
  InviteRecord,
  InvitePermissionSnapshot,
  InviteStatus,
  InviteAuthMode,
  InviteEligibilityContext,
  InviteProjectPolicy,
  NormalizedInviteRoles,
  CreateInviteInput,
  CreateInviteResult,
} from './invites-store.js';
export { PasswordResetStore } from './password-reset-store.js';
export type { PasswordResetRecord } from './password-reset-store.js';
export { ApiTokensStore } from './api-tokens-store.js';
export type { ApiTokenRealm, ApiTokenRecord, CreateApiTokenInput } from './api-tokens-store.js';
export {
  TOKEN_PURPOSES,
  BUILTIN_ACCESS_PROFILE_IDS,
  BUILTIN_ACCESS_PROFILES,
  isValidTokenPurpose,
  resolveTokenPermissionsInput,
} from './access-profiles.js';
export type {
  TokenPurpose,
  BuiltinAccessProfileId,
  AccessProfileDescriptor,
  ResolveTokenPermissionsInputOptions,
  ResolveTokenPermissionsResult,
} from './access-profiles.js';
export { PlatformAppsStore, isValidProjectId } from './platform-apps-store.js';
export type {
  PlatformAppRecord,
  CreatePlatformAppInput,
  PlatformAppPermissions,
} from './platform-apps-store.js';
export {
  SessionsStore,
  isSessionFamilyActive,
  RefreshNotFoundError,
  RefreshExpiredError,
  RefreshReuseDetectedError,
} from './sessions-store.js';
export type {
  SessionFamily,
  SessionSurface,
  CreateSessionInput,
  CreateSessionResult,
  RotateRefreshResult,
  SessionsStoreOptions,
} from './sessions-store.js';
export { createPasswordPolicy } from './password-policy.js';
export type {
  PasswordPolicy,
  PasswordPolicyOptions,
  PasswordPolicyLogger,
  ValidationResult,
} from './password-policy.js';
export { issueCsrfToken, verifyCsrfToken } from './csrf.js';
export { createRateLimiter } from './rate-limit.js';
export type { RateLimiter, RateLimitConfig, RateLimitResult } from './rate-limit.js';
export { createTenantResolver, RESERVED_SUBDOMAINS } from './tenant-resolver.js';
export type { TenantResolver, TenantResolverOptions } from './tenant-resolver.js';
export { createEmailPasswordProvider } from './providers/email-password.js';
export type { EmailPasswordProviderOptions } from './providers/email-password.js';
export {
  createOidcProvider,
  testOidcProviderConnection,
  extractClaimPath,
  OidcConfigSchema,
  ALLOWED_OIDC_ALGORITHMS,
} from './providers/oidc.js';
export type {
  OidcProviderConfig,
  OidcSigningAlgorithm,
  OidcTokenAuthMethod,
  OidcFetchUserInfoMode,
  OidcPreset,
  OidcConnectionCheck,
  OidcConnectionTestResult,
} from './providers/oidc.js';
export {
  createHardenedOidcFetch,
  assertSafeOutboundUrl,
  isBlockedOutboundIp,
  isBlockedOutboundHostname,
  validateCaCertPem,
  readBoundedJson,
  OIDC_HTTP_TIMEOUT_MS,
  OIDC_MAX_RESPONSE_BYTES,
  OIDC_MAX_CA_PEM_BYTES,
} from './providers/oidc-http.js';
export type {
  HardenedOidcFetchOptions,
  HardenedOidcFetchHandle,
} from './providers/oidc-http.js';
export {
  ProviderRegistry,
  normalizeAuthAdapter,
  evaluateLiveOperationalState,
  validateCredentialsAgainstSchema,
  redactCredentialsPayload,
  LEGACY_PASSWORD_FIELDS,
  DEFAULT_MAX_CREDENTIAL_FIELD_LENGTH,
} from './provider-registry.js';
export type {
  ProviderSummary,
  ProviderInfo,
  NormalizedAuthAdapter,
  RedirectStartContext,
  VerifiedExternalIdentity,
  AuthAdapterResult,
  GatewayIdentityResult,
  GatewayProviderPublicDescriptor,
  GatewayRedirectIdentityProvider,
} from './provider-registry.js';
export {
  loadIdentityProviders,
  buildCandidateProviderRegistry,
  activateIdentityProviders,
  resolveInstalledAdapterPackageRoot,
  verifyAdapterPackagePolicy,
  BUILTIN_FACTORIES,
  DEFAULT_MINIMUM_RELEASE_AGE_MINUTES,
} from './provider-loader.js';
export type {
  ProvidersConfig,
  ProviderConfigEntry,
  ResolvedProviderMetadata,
  BuildCandidateRegistryResult,
  BuildCandidateRegistryOptions,
  AdapterLockMetadata,
  AdapterPackagePolicyOptions,
  VerifiedAdapterPackageInfo,
  LoadIdentityProvidersOptions,
  ActivateIdentityProvidersResult,
} from './provider-loader.js';
export { OAuthStateStore } from './oauth-state-store.js';
export type { OAuthStateRecord, OAuthStateStoreOptions } from './oauth-state-store.js';
export { createStubPDP } from './stub-pdp.js';
export type { StubPDPOptions } from './stub-pdp.js';
// Re-export PDP & principal types from core-contracts so consumers can import everything
// from @kb-labs/gateway-auth without also depending on @kb-labs/core-contracts.
export type {
  IPolicyDecisionPoint,
  PolicyDecision,
  Identity,
  Resource,
  PolicyContext,
  AuthenticatedPrincipal,
  AuthenticatedPrincipalKind,
  HumanPrincipal,
  PatPrincipal,
  PatScopeConstraints,
  ProxySessionPrincipal,
  PlatformAppPrincipal,
  HostRunnerPrincipal,
  AutomationPrincipal,
  MachinePrincipal,
  LocalPrincipal,
  HumanAssurance,
  AuthorizationScope,
  AuthorizationPlane,
  AuthorizationResource,
  AuthorizationRequest,
  AuthorizationDecision,
  InitiatingPrincipalRef,
} from '@kb-labs/core-contracts';
export { ensureBootstrapAdmin } from './bootstrap-admin.js';
export { evaluateAuthReadiness } from './auth-readiness.js';
export type {
  AuthIssue,
  AuthIssueCode,
  AuthReadiness,
  AuthReadinessInput,
  BootstrapStatus,
} from './auth-readiness.js';
export type {
  BootstrapOutcome,
  BootstrapConfig,
  BootstrapAdminLogger,
  EnsureBootstrapAdminOptions,
} from './bootstrap-admin.js';
export { resetAdmin, ResetAdminError } from './reset-admin.js';
export type {
  ResetAdminOptions,
  ResetAdminResult,
  ResetAdminRepair,
  ResetAdminLogger,
} from './reset-admin.js';
export { ensureBootstrapCliCredentials, CLI_BOOTSTRAP_HANDLE } from './bootstrap-cli-credentials.js';
export type {
  BootstrapCliCredentialsLogger,
  EnsureBootstrapCliCredentialsOptions,
} from './bootstrap-cli-credentials.js';
export { createUserAuthService, AuthError } from './user-auth-service.js';
export type {
  UserAuthServiceOptions,
  PublicUser,
  TokenInfo,
  SessionResult,
  LoginInput,
  DeviceCtx,
  ChangePasswordInput,
  ActivateInput,
  CompletePasswordResetInput,
  AuthErrorCode,
} from './user-auth-service.js';

// ── ADR-0063 Unified Project-Scoped RBAC, Auth Adapters, & Break-Glass Recovery ──

export {
  GatewayAuthError,
  REDACTED_VALUE,
  isSensitiveFieldName,
  redactSensitiveValue,
  redactSensitiveRecord,
} from './rbac-errors.js';
export type {
  GatewayAuthCatalogCode,
  GatewayAuthErrorDetails,
  GatewayAuthErrorOptions,
} from './rbac-errors.js';

export { runInDocumentTransaction } from './tx-runner.js';
export type { DocumentWriteTarget } from './tx-runner.js';

export {
  PolicyRevisionsStore,
  RBAC_UPDATED_TOPIC,
} from './policy-revisions-store.js';
export type {
  PolicyRevisionEvent,
  PolicyRevisionRecord,
  PolicyRevisionsStoreOptions,
  BumpPolicyRevisionOptions,
} from './policy-revisions-store.js';

export { SecurityAuditStore } from './security-audit-store.js';
export type {
  SecurityAuditOutcome,
  SecurityAuditEvent,
  AppendSecurityAuditInput,
  ListSecurityAuditOptions,
} from './security-audit-store.js';

export {
  RolesStore,
  BUILTIN_ROLE_IDS,
  ORG_ADMIN_DEFAULT_PERMISSIONS,
  ORG_MEMBER_DEFAULT_PERMISSIONS,
  GUEST_DEFAULT_PERMISSIONS,
  REGISTRY_AUTHOR_DEFAULT_PERMISSIONS,
  PROJECT_ADMIN_DEFAULT_PERMISSIONS,
  DEVELOPER_DEFAULT_PERMISSIONS,
  VIEWER_DEFAULT_PERMISSIONS,
  isValidCustomRolePermissionId,
} from './roles-store.js';
export type {
  RoleScope,
  BuiltInRoleId,
  RoleRecord,
  CreateCustomRoleInput,
  UpdateRoleInput,
  RoleMutationOptions,
  RolesStoreOptions,
} from './roles-store.js';

export { ProjectMembershipsStore } from './project-memberships-store.js';
export type {
  ProjectMembershipMode,
  ProjectVisibility,
  ProjectMembershipRecord,
  ProjectAccessRecord,
  TenantRbacSettingsRecord,
  SetProjectMembershipInput,
  ProjectMembershipMutationOptions,
  ProjectMembershipsStoreOptions,
} from './project-memberships-store.js';

export {
  RoleBindingsStore,
  ORG_SCOPE_PROJECT_ID,
  normalizeBindingProjectId,
} from './role-bindings-store.js';
export type {
  RoleBindingScopeType,
  RoleBindingOriginType,
  RoleBindingRecord,
  AddRoleBindingInput,
  RoleBindingMutationOptions,
  RoleBindingsStoreOptions,
} from './role-bindings-store.js';

export {
  IdpGroupMappingsStore,
  DEFAULT_MAX_GROUP_CLAIM_AGE_MS,
} from './idp-group-mappings-store.js';
export type {
  IdpGroupMappingRecord,
  CreateIdpGroupMappingInput,
  UpdateIdpGroupMappingInput,
  IdpMappingMutationOptions,
  IdpGroupMappingsStoreOptions,
} from './idp-group-mappings-store.js';

export {
  AutomationGrantsStore,
  AutomationGrantConflictError,
} from './automation-grants-store.js';
export type {
  AutomationTriggerKind,
  AutomationGrantRecord,
  UpsertAutomationGrantInput,
  RestoreAutomationGrantSnapshot,
  AutomationGrantMutationOptions,
  AutomationGrantsStoreOptions,
} from './automation-grants-store.js';

export {
  RbacPluginCatalogStore,
  ORG_ONLY_PLATFORM_PERMISSIONS,
} from './rbac-plugin-catalog-store.js';
export type {
  PluginDefaultGrantTier,
  PluginDeclaredCapabilityInput,
  InstalledPluginCatalogInput,
  RbacPluginCatalogEntry,
  PlatformCatalogPermissionDescriptor,
  RbacPluginCatalogDescriptor,
  RbacPermissionCatalog,
  RbacPluginCatalogStoreOptions,
} from './rbac-plugin-catalog-store.js';

export {
  createPolicyPDP,
  tenantHasCanonicalRbac,
  doesPrincipalSatisfyAssurance,
  expandWildcardPermissions,
  intersectPermissionSets,
} from './policy-pdp.js';
export type {
  AssuranceEvaluationOptions,
  WorkflowStepAuthorityOptions,
  WorkflowStepAuthorityResult,
  ScopedPermissionsResult,
  UnifiedPolicyDecisionPoint,
  PolicyPDPOptions,
} from './policy-pdp.js';

export {
  assertMinimumAssurance,
  assertOwnerMutationAllowed,
  assertIamImpactAllowed,
  extractCallerActorId,
  hasHumanAssurance,
  isInstallationOperator,
  requireInstallationOperator,
  evaluateStorageCleanupAccess,
} from './iam-guards.js';
export type {
  IamAdminPermission,
  OwnerProtectedOperation,
  AssertOwnerMutationOptions,
  DirectRoleImpactDescriptor,
  PreComputedSubjectScopeDiff,
  ScopedPermissionSet,
  AssertIamImpactInput,
  InstallationOperatorCandidate,
  InstallationOperatorOptions,
  StorageCleanupPdpInput,
  StorageCleanupAccessDecision,
} from './iam-guards.js';

export {
  runRbacStartupMigration,
  classifyTenantRevisionState,
  RBAC_MIGRATION_STATE_COLLECTION,
  ensureRbacMigrationStateSchema,
} from './rbac-migration.js';
export type {
  TenantRevisionState,
  TenantMigrationOutcomeStatus,
  OwnerAmbiguityReason,
  TenantRbacMigrationResult,
  RbacMigrationStateDoc,
  RbacStartupMigrationOptions,
  RbacStartupMigrationReport,
} from './rbac-migration.js';

export {
  AuthProviderInstancesStore,
  canonicalizeIssuerOrDirectoryId,
  deterministicBuiltInEmailPasswordNamespaceId,
  deterministicBuiltInEmailPasswordIssuer,
} from './auth-provider-instances-store.js';
export type {
  ProviderAssurancePolicy,
  AuthProviderInstanceStatus,
  AuthProviderInstanceRecord,
  RegisterAuthProviderInstanceInput,
  AuthProviderInstancesStoreOptions,
} from './auth-provider-instances-store.js';

export { UserIdentitiesStore } from './user-identities-store.js';
export type {
  IdentityConflictStatus,
  UserIdentityRecord,
  CreateUserIdentityInput,
  UpdateUserIdentityLoginPatch,
} from './user-identities-store.js';

export {
  AuthTransactionStore,
  KvAssertionReplayGuard,
  AUTH_TX_COOKIE_GET,
  AUTH_TX_COOKIE_POST,
  AUTH_TX_COOKIE_PATH,
  MAX_CROSS_SITE_CALLBACK_POST_BYTES,
  sanitizeReturnToPath,
  validateLoopbackRedirectUri,
  assertCrossSitePostBodyWithinLimit,
  buildAuthTransactionCookie,
} from './auth-transaction-store.js';
export type {
  AuthTransactionCookieDescriptor,
  AuthTransactionFlowType,
  AuthTransactionRecord,
  CreateAuthTransactionInput,
  CreatedAuthTransaction,
  ConsumeAuthCallbackInput,
  ConsumeAuthCallbackResult,
  PendingCliLoopbackConsentRecord,
  DeviceAuthorizationRecord,
  DevicePollOutcome,
  AuthTransactionStoreOptions,
} from './auth-transaction-store.js';

export { AccountResolver, validateInviteAuthorizationInTx } from './account-resolver.js';
export type {
  AccountProvisioningConfig,
  AccountResolveInput,
  AccountResolutionOutcome,
  AccountResolveResult,
  AccountResolverOptions,
  ValidateInviteAuthorizationDeps,
  ValidateInviteAuthorizationResult,
} from './account-resolver.js';

export {
  parseNormalizedIp,
  parseCidr,
  isTrustedProxyRemoteAddress,
  stripUntrustedProxyHeaders,
  inspectProxyIdentityHeaders,
  verifyBrowserSameOriginAndCsrf,
  resolveProxyLogoutOutcome,
  authenticateTrustedProxyRequest,
} from './trusted-proxy.js';
export type {
  ProxyHeaderInspectionResult,
  ProxyLogoutOutcome,
  AuthenticateTrustedProxyInput,
} from './trusted-proxy.js';

export {
  RecoveryTokensStore,
  DEFAULT_RECOVERY_CODE_TTL_MS,
  hashRecoveryCode,
} from './recovery-tokens-store.js';
export type {
  RecoveryTokenRecord,
  InsertRecoveryTokenDigestInput,
} from './recovery-tokens-store.js';

export {
  RESERVED_AUTHOR_HANDLES,
  canonicalizeAuthorHandle,
  validateAuthorHandle,
  isReservedAuthorHandle,
} from './author-handle.js';

export {
  AuthorHandlesStore,
} from './author-handles-store.js';
export type {
  AuthorHandleRecord,
  ReserveAuthorHandleInput,
} from './author-handles-store.js';

export {
  AuthorRecoveryCodesStore,
  AUTHOR_RECOVERY_CODE_COUNT,
  generateAuthorRecoveryCode,
  normalizeAuthorRecoveryCode,
  hashAuthorRecoveryCode,
} from './author-recovery-codes-store.js';
export type {
  AuthorRecoveryCodeRecord,
  IssueAuthorRecoverySetInput,
  IssueAuthorRecoverySetResult,
  ConsumeAuthorRecoveryCodeInput,
} from './author-recovery-codes-store.js';

export {
  createRegistryAuthorService,
  RegistryAuthorError,
  DEFAULT_AUTHOR_PAT_TTL_MS,
} from './registry-author-service.js';
export type {
  RegistryAuthorErrorCode,
  RegistryAuthorServiceOptions,
  RegistryAuthorSignupInput,
  RegistryAuthorRecoverInput,
  RegistryAuthorLoginInput,
  RegistryAuthorIssuedToken,
  RegistryAuthorSignupResult,
  RegistryAuthorRecoverResult,
  RegistryAuthorService,
} from './registry-author-service.js';

export {
  recoverOwner,
  exchangeRecoveryCode,
  unlinkOwnerRecoveryFile,
  sweepExpiredOwnerRecoveryArtifacts,
  resolveOwnerRecoveryFilePath,
  RECOVERY_DIR_REL_PATH,
  OWNER_RECOVERY_FILENAME,
  RECOVERY_SESSION_TTL_MS,
} from './recover-owner.js';
export type {
  RecoverOwnerOptions,
  RecoverOwnerResult,
  ExchangeRecoveryCodeOptions,
  ExchangeRecoveryCodeResult,
} from './recover-owner.js';

export { authorizePausedRunContinuation } from './continuation-auth.js';
export type {
  PausedRunContinuationInput,
  PausedRunContinuationDeps,
  PausedRunContinuationResult,
} from './continuation-auth.js';

export {
  isBootstrapAdminUsable,
  isUsableAdmin,
  evaluateUserSignInMethods,
} from './usable-admin.js';
export type {
  UsableAdminOptions,
  UsableAdminResult,
  EffectiveSignInProviderState,
  EvaluateUserSignInMethodsInput,
  UsableSignInMethod,
  EvaluateUserSignInMethodsResult,
} from './usable-admin.js';

export {
  createAuthSecretCipher,
  validateUiSecretEnvVar,
  cloneEncryptedSecretEnvelope,
  DEFAULT_ALLOWED_SECRET_ENV_PREFIXES,
  FORBIDDEN_SECRET_ENV_PREFIXES,
} from './auth-secret-cipher.js';
export type {
  EncryptedSecretEnvelope,
  SecretAadContext,
  AuthSecretCipher,
  AuthSecretCipherOptions,
} from './auth-secret-cipher.js';

export { AuthProviderConfigsStore } from './auth-provider-configs-store.js';
export type {
  OidcProviderPreset,
  AuthProviderSecretSource,
  AuthProviderConfigRecord,
  UpsertAuthProviderConfigInput,
} from './auth-provider-configs-store.js';

export {
  AuthSettingsStore,
  createDefaultAuthTenantSettings,
} from './auth-settings-store.js';
export type {
  ProvisioningMode,
  AuthProvisioningSettings,
  AuthTenantSettingsRecord,
  UpsertAuthTenantSettingsInput,
} from './auth-settings-store.js';

export {
  resolveEffectiveAuthState,
  RuntimeAuthConfigManager,
  AuthConfigurationService,
} from './auth-configuration-service.js';
export type {
  AuthProviderSource,
  AuthProviderConflictCode,
  AuthProviderConflict,
  EffectiveProviderEntry,
  AdminAuthProviderView,
  AdminProvidersListResult,
  RuntimeAuthSnapshot,
  ResolveEffectiveAuthStateInput,
  ResolvedEffectiveAuthState,
  RuntimeAuthConfigManagerOptions,
  OidcSecretMutationInput,
  CreateOidcProviderInput,
  UpdateProviderInput,
  DeleteProviderInput,
  UpdateProvisioningInput,
  TestDraftOidcInput,
  UnlinkUserIdentityInput,
  AuthConfigurationServiceOptions,
} from './auth-configuration-service.js';
