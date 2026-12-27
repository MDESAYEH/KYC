/**
 * Typed, env-based configuration. No secrets, URLs or credentials have defaults in code.
 * Values are read from process.env (populated by the deployment's secret store / .env).
 */
export interface AppConfig {
  nodeEnv: string;
  port: number;
  reis: {
    baseUrl: string | undefined;
    tenant: string | undefined;
    userName: string | undefined;
    password: string | undefined;
    timeoutMs: number | undefined;
    /** REIS systemName sent on every request: "FLEXCUBE" (upper case, bank decision 08/12/2026). */
    systemName: string;
  };
  webhook: {
    /** 'bearer' (agreed with Reis, V1.4) | 'unrestricted-dev' (dev/test only). Unset = deny all. */
    securityMode: string | undefined;
    /** Token Reis sends as "Authorization: Bearer <token>" (WEBHOOK_BEARER_TOKEN). Secret. */
    bearerToken: string | undefined;
  };
  /**
   * FLEXCUBE Oracle database (UAT1 / PROD). Used to write the staging table
   * STTM_KYC_REIS_PAYLOAD_CUSTOM. Unset outside production = mock updater (dev/test only).
   */
  flexcube: {
    dbUser: string | undefined;
    dbPassword: string | undefined;
    dbConnectString: string | undefined;
    /** Optional owner schema of the FLEXCUBE tables (FLEXCUBE_DB_SCHEMA), e.g. FCUBS. */
    dbSchema: string | undefined;
    stagingTable: string;
    /** Poll the FLEXCUBE trigger table (FLEXCUBE_POLL_ENABLED=true). Off by default. */
    pollEnabled: boolean;
    /** Pause between two passes (FLEXCUBE_POLL_INTERVAL_MS, minimum 1000, default 10000). */
    pollIntervalMs: number;
    /** Maximum KYCs taken per pass. */
    pollBatchSize: number;
    /**
     * Optional cut-off (FLEXCUBE_SYNC_START_DATE, ISO date/timestamp) compared with STTM_KYC_MASTER.MAKER_DT_STAMP.
     * Empty = every U row of the trigger table (FCUBS sets U only for authorized new / modified CIFs).
     */
    syncStartDate: string | undefined;
    /** Staging PROCESS_STATUS of a claimed row (FLEXCUBE_STAGING_STATUS_IN_PROGRESS, default W). */
    stagingStatusInProgress: string;
    /** Column of STTM_KYC_CORP_KEYPERSONS holding the party type I / C (FLEXCUBE_KEYPERSON_TYPE_COLUMN). */
    keypersonTypeColumn: string;
    /** FLEXCUBE_KEYPERSON_IDENTITY: DOCUMENT (default), CIF_PARTY or CIF_REFERENCE (flexcube/related-party.ts). */
    keypersonIdentity: string;
    /** Attempts per CIF revision before it is set to E (FLEXCUBE_SYNC_MAX_ATTEMPTS, default 5). */
    syncMaxAttempts: number;
    /** Wait before another attempt (FLEXCUBE_SYNC_RETRY_DELAY_MS, default 60000). */
    syncRetryDelayMs: number;
    /** Wait before a validation failure is read again (FLEXCUBE_SYNC_RECHECK_DELAY_MS, default 300000). */
    syncRecheckDelayMs: number;
    /** Only these CIFs are sent (FLEXCUBE_SYNC_CIF_ALLOWLIST, comma separated). Empty = every CIF. */
    syncCifAllowlist: string[];
    /** Minimum time between two submissions of a KYC through R (FLEXCUBE_SYNC_REVALUE_MIN_GAP_MS, default 300000). */
    syncRevalueMinGapMs: number;
    /** Write STTM_CUSTOMER_CUSTOM.SCAN_TIME at each send (FLEXCUBE_SCAN_TIME_ENABLED=true; needs the column). */
    scanTimeEnabled: boolean;
  };
  /**
   * Authorization of the accounts OBDX opens, once REIS cleared the customer (FCUBSIAService AuthorizeIACustAcc).
   * Off unless OBDX_AUTH_ENABLED=true; needs SELECT on STTM_CUST_ACCOUNT and a checker user in FLEXCUBE.
   */
  obdxAuth: {
    enabled: boolean;
    /** FCUBSIAService endpoint (OBDX_AUTH_SERVICE_URL), e.g. http://host:9005/FCUBSIAService/FCUBSIAService. */
    serviceUrl: string | undefined;
    /** FCUBS_HEADER/SOURCE (OBDX_AUTH_SOURCE, default FCAT). */
    source: string;
    /**
     * FLEXCUBE user that authorizes (OBDX_AUTH_USER_ID). Never the OBDX maker FCATOP: FLEXCUBE refuses a maker
     * authorizing its own record (ST-VALS-100, UAT1 14/12/2026). UAT1: TEST004 (shared with people). Production: a
     * user dedicated to the adapter, e.g. FCATAUT (Abhilash, 14/12/2026), that nobody signs in with.
     */
    userId: string | undefined;
    /** FCUBS_HEADER/ENTITY (OBDX_AUTH_ENTITY), optional. */
    entity: string | undefined;
    /** MAKER_ID of the accounts OBDX opens (OBDX_AUTH_MAKER_ID, default FCATOP). */
    makerId: string;
    /** Pause between two passes (OBDX_AUTH_INTERVAL_MS, minimum 1000, default 10000). */
    intervalMs: number;
    /** Accounts per pass (OBDX_AUTH_BATCH_SIZE, 1..200, default 20). */
    batchSize: number;
    /** HTTP timeout of one call (OBDX_AUTH_TIMEOUT_MS, default 30000). */
    timeoutMs: number;
    /** Only accounts of these branches (OBDX_AUTH_BRANCHES, comma separated, e.g. 001). Empty = every branch. */
    branches: string[];
    /** Failed calls per account revision before it is left to a branch user (OBDX_AUTH_MAX_ATTEMPTS, default 3). */
    maxAttempts: number;
    /** Wait before another call after a failure (OBDX_AUTH_RETRY_DELAY_MS, default 300000). */
    retryDelayMs: number;
  };
  /**
   * Registration in NAD (CBL National Alias Directory) of the accounts the adapter authorized. Off unless
   * OBDX_NAD_ENABLED=true; needs OBDX_AUTH_ENABLED=true.
   */
  nad: {
    enabled: boolean;
    /** Gateway base URL (NAD_BASE_URL), e.g. https://naduat.aiib.ly */
    baseUrl: string | undefined;
    /** Sent as X-API-Key (NAD_API_KEY). Secret. */
    apiKey: string | undefined;
    /** HTTP timeout (NAD_TIMEOUT_MS, default 30000). */
    timeoutMs: number;
    /** TABLE.COLUMN of the national id (OBDX_NAD_NATIONAL_ID_COLUMN): STTM_CUSTOMER.x, STTM_KYC_RETAIL.x or STTM_CUST_PERSONAL.x. */
    nationalIdColumn: string | undefined;
    /** TABLE.COLUMN of the mobile number (OBDX_NAD_PHONE_COLUMN, default STTM_KYC_RETAIL.MOBILE_TEL_NO). */
    phoneColumn: string;
    /** full (default) or without-branch (OBDX_NAD_ACCOUNT_NUMBER_FORMAT): NAD accepts 10 to 15 digits. */
    accountNumberFormat: string;
    /** Only Libyan customers (OBDX_NAD_LIBYANS_ONLY, default true). */
    libyansOnly: boolean;
    /** This bank's code in NAD answers (NAD_INSTITUTION_CODE, default 028): a 409 is accepted only for it. */
    institutionCode: string;
    batchSize: number;
    /** Attempts per account before it is left to an operator (OBDX_NAD_MAX_ATTEMPTS, default 5). */
    maxAttempts: number;
    /** Wait after a failure (OBDX_NAD_RETRY_DELAY_MS, default 300000). */
    retryDelayMs: number;
  };
  /**
   * Messages of the OBDX flow (SMS to the customer, mail to compliance). Off unless OBDX_NOTIFY_ENABLED=true.
   * Only the log channel exists until the SMS gateway and the mail server are given.
   */
  /**
   * Reconciliation of OBDX accounts authorized in FLEXCUBE but never recorded by the adapter (lost SOAP answer,
   * branch authorization). Off unless OBDX_RECON_ENABLED=true; dry run unless OBDX_RECON_DRY_RUN=false. Runs inside
   * the OBDX authorization pass (needs OBDX_AUTH_ENABLED=true).
   */
  obdxRecon: {
    enabled: boolean;
    dryRun: boolean;
    /** OBDX_RECON_INTERVAL_MS, default 900000 (15 minutes), minimum 60000. */
    intervalMs: number;
    /** Go-live on the DATABASE clock (OBDX_RECON_SINCE, ISO): only CLEAN decisions received since then count. */
    since: string | undefined;
    /** Go-live as a FLEXCUBE BUSINESS date (OBDX_RECON_BUSINESS_SINCE, YYYY-MM-DD): older accounts are never read. */
    businessSince: string | undefined;
    /** OBDX_RECON_LOOKBACK_DAYS, default 30 (1..366): business days looked back at each run. */
    lookbackDays: number;
    /** Rows per page (OBDX_RECON_MAX_ROWS, default 200, 1..1000). */
    maxRows: number;
    /** Pages per branch and run (OBDX_RECON_MAX_PAGES, default 50, 1..1000): reaching it leaves the run INCOMPLETE. */
    maxPages: number;
    /**
     * OBDX_RECON_ADAPTER_CHECKERS (comma separated), default OBDX_AUTH_USER_ID: the adapter's own users. They only
     * refine the review reason (ADAPTER_USER_UNPROVEN); they never prove that the adapter authorized an account.
     */
    adapterCheckers: string[];
  };
  obdxNotify: {
    enabled: boolean;
    /** Decisions / authorizations before this are never announced (OBDX_NOTIFY_SINCE, ISO, database clock). */
    since: string | undefined;
    /** OBDX_NOTIFY_CHANNEL: log (default, nothing leaves the adapter) or masafa (the Masafa SMS gateway). */
    channel: string;
    /** Masafa SMS gateway, used when OBDX_NOTIFY_CHANNEL=masafa. */
    masafa: {
      /** MASAFA_BASE_URL, default https://rasaelV2.almasafa.ly */
      baseUrl: string;
      /** MASAFA_USERNAME */
      username: string | undefined;
      /** MASAFA_PASSWORD. Secret. */
      password: string | undefined;
      /** MASAFA_SENDER_ID (optional): the registered sender name or number. */
      senderId: string | undefined;
      /** MASAFA_TIMEOUT_MS, default 15000. */
      timeoutMs: number;
    };
    intervalMs: number;
    batchSize: number;
    maxAttempts: number;
    retryDelayMs: number;
    /** OBDX_NOTIFY_STUCK_MS: a message left SENDING this long goes to UNKNOWN (default 15 min, at least 1 min). */
    stuckAfterMs: number;
    /** OBDX_SMS_TEXT_UNDER_REVIEW / _BLOCKED / _ACCOUNT_OPENED (drafts by default). */
    texts: { UNDER_REVIEW?: string; BLOCKED?: string; ACCOUNT_OPENED?: string };
    /** OBDX_SMS_TEXT_ACCOUNT_OPENED_NAD_OK / _NAD_PHONE / _NAD_FAILED (drafts by default). */
    nadTexts: { NAD_OK?: string; NAD_PHONE?: string; NAD_FAILED?: string };
    /** OBDX_NOTIFY_NAD_WAIT_MS: with NAD on, longest wait of "account opened" for NAD's answer (default 30 min). */
    nadWaitMs: number;
  };
  /**
   * The adapter's own database (cases, webhook audit, OBDX accounts, messages). `oracle` in production
   * (bank decision 16/12/2026: its own schema on the bank's Oracle, see docs/persistence.md); `sqlite` for local
   * development, tests and UAT1 only.
   */
  database: {
    type: string;
    sqlitePath: string | undefined;
    /** DB_ORACLE_USER: owner of the adapter's tables (e.g. KYC_ADAPTER), never the FLEXCUBE user. */
    oracleUser: string | undefined;
    /** DB_ORACLE_PASSWORD. Secret. */
    oraclePassword: string | undefined;
    /** DB_ORACLE_CONNECT_STRING: Easy Connect, e.g. host:1521/SERVICE. */
    oracleConnectString: string | undefined;
    /** DB_ORACLE_POOL_MAX: connections kept by the adapter (default 5). */
    oraclePoolMax: number | undefined;
    /**
     * DB_ORACLE_SCHEMA (optional): the schema that owns the adapter's tables when it is not DB_ORACLE_USER (e.g. the
     * DBA created them under another user and granted SELECT / INSERT / UPDATE). Each connection then runs
     * ALTER SESSION SET CURRENT_SCHEMA. Unset: the tables are DB_ORACLE_USER's own (default).
     */
    oracleSchema?: string;
  };
}

const num = (v: string | undefined): number | undefined =>
  v !== undefined && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : undefined;
const clamp = (v: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Math.round(v)));
const atLeast = (v: number, min: number): number => Math.max(min, Math.round(v));
const str = (v: string | undefined): string | undefined =>
  v !== undefined && v.trim() !== '' ? v : undefined;

export function loadConfiguration(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    nodeEnv: env.NODE_ENV ?? 'development',
    port: num(env.PORT) ?? 3000,
    reis: {
      baseUrl: str(env.REIS_BASE_URL),
      tenant: str(env.REIS_TENANT),
      userName: str(env.REIS_USERNAME),
      password: str(env.REIS_PASSWORD),
      timeoutMs: num(env.REIS_TIMEOUT_MS),
      systemName: str(env.REIS_SYSTEM_NAME) ?? 'FLEXCUBE',
    },
    webhook: {
      securityMode: str(env.WEBHOOK_SECURITY_MODE),
      bearerToken: str(env.WEBHOOK_BEARER_TOKEN),
    },
    flexcube: {
      dbUser: str(env.FLEXCUBE_DB_USER),
      dbPassword: str(env.FLEXCUBE_DB_PASSWORD),
      dbConnectString: str(env.FLEXCUBE_DB_CONNECT_STRING),
      dbSchema: str(env.FLEXCUBE_DB_SCHEMA),
      stagingTable: str(env.FLEXCUBE_STAGING_TABLE) ?? 'STTM_KYC_REIS_PAYLOAD_CUSTOM',
      pollEnabled: env.FLEXCUBE_POLL_ENABLED === 'true',
      pollIntervalMs: atLeast(num(env.FLEXCUBE_POLL_INTERVAL_MS) ?? 10_000, 1_000),
      pollBatchSize: clamp(num(env.FLEXCUBE_POLL_BATCH_SIZE) ?? 20, 1, 200),
      syncStartDate: str(env.FLEXCUBE_SYNC_START_DATE),
      stagingStatusInProgress: str(env.FLEXCUBE_STAGING_STATUS_IN_PROGRESS) ?? 'W',
      keypersonTypeColumn: str(env.FLEXCUBE_KEYPERSON_TYPE_COLUMN) ?? 'KYC_KEYPERSON_TYPE',
      keypersonIdentity: str(env.FLEXCUBE_KEYPERSON_IDENTITY) ?? 'DOCUMENT',
      syncMaxAttempts: atLeast(num(env.FLEXCUBE_SYNC_MAX_ATTEMPTS) ?? 5, 1),
      syncRetryDelayMs: atLeast(num(env.FLEXCUBE_SYNC_RETRY_DELAY_MS) ?? 60_000, 1_000),
      syncRecheckDelayMs: atLeast(num(env.FLEXCUBE_SYNC_RECHECK_DELAY_MS) ?? 300_000, 1_000),
      syncCifAllowlist: (env.FLEXCUBE_SYNC_CIF_ALLOWLIST ?? '')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean),
      syncRevalueMinGapMs: atLeast(num(env.FLEXCUBE_SYNC_REVALUE_MIN_GAP_MS) ?? 300_000, 0),
      scanTimeEnabled: env.FLEXCUBE_SCAN_TIME_ENABLED === 'true',
    },
    obdxAuth: {
      enabled: env.OBDX_AUTH_ENABLED === 'true',
      serviceUrl: str(env.OBDX_AUTH_SERVICE_URL),
      source: str(env.OBDX_AUTH_SOURCE) ?? 'FCAT',
      userId: str(env.OBDX_AUTH_USER_ID),
      entity: str(env.OBDX_AUTH_ENTITY),
      makerId: str(env.OBDX_AUTH_MAKER_ID) ?? 'FCATOP',
      branches: (env.OBDX_AUTH_BRANCHES ?? '')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean),
      intervalMs: atLeast(num(env.OBDX_AUTH_INTERVAL_MS) ?? 10_000, 1_000),
      batchSize: clamp(num(env.OBDX_AUTH_BATCH_SIZE) ?? 20, 1, 200),
      timeoutMs: atLeast(num(env.OBDX_AUTH_TIMEOUT_MS) ?? 30_000, 1_000),
      maxAttempts: atLeast(num(env.OBDX_AUTH_MAX_ATTEMPTS) ?? 3, 1),
      retryDelayMs: atLeast(num(env.OBDX_AUTH_RETRY_DELAY_MS) ?? 300_000, 1_000),
    },
    nad: {
      enabled: env.OBDX_NAD_ENABLED === 'true',
      baseUrl: str(env.NAD_BASE_URL),
      apiKey: str(env.NAD_API_KEY),
      timeoutMs: atLeast(num(env.NAD_TIMEOUT_MS) ?? 30_000, 1_000),
      nationalIdColumn: str(env.OBDX_NAD_NATIONAL_ID_COLUMN),
      phoneColumn: str(env.OBDX_NAD_PHONE_COLUMN) ?? 'STTM_KYC_RETAIL.MOBILE_TEL_NO',
      accountNumberFormat: str(env.OBDX_NAD_ACCOUNT_NUMBER_FORMAT) ?? 'full',
      libyansOnly: env.OBDX_NAD_LIBYANS_ONLY !== 'false',
      institutionCode: str(env.NAD_INSTITUTION_CODE) ?? '028',
      batchSize: clamp(num(env.OBDX_NAD_BATCH_SIZE) ?? 20, 1, 200),
      maxAttempts: atLeast(num(env.OBDX_NAD_MAX_ATTEMPTS) ?? 5, 1),
      retryDelayMs: atLeast(num(env.OBDX_NAD_RETRY_DELAY_MS) ?? 300_000, 1_000),
    },
    obdxRecon: {
      enabled: env.OBDX_RECON_ENABLED === 'true',
      dryRun: env.OBDX_RECON_DRY_RUN !== 'false',
      intervalMs: atLeast(num(env.OBDX_RECON_INTERVAL_MS) ?? 900_000, 60_000),
      since: str(env.OBDX_RECON_SINCE),
      businessSince: str(env.OBDX_RECON_BUSINESS_SINCE),
      lookbackDays: clamp(num(env.OBDX_RECON_LOOKBACK_DAYS) ?? 30, 1, 366),
      maxRows: clamp(num(env.OBDX_RECON_MAX_ROWS) ?? 200, 1, 1000),
      maxPages: clamp(num(env.OBDX_RECON_MAX_PAGES) ?? 50, 1, 1000),
      adapterCheckers: (env.OBDX_RECON_ADAPTER_CHECKERS ?? env.OBDX_AUTH_USER_ID ?? '')
        .split(',')
        .map((u) => u.trim())
        .filter((u) => u.length > 0),
    },
    obdxNotify: {
      enabled: env.OBDX_NOTIFY_ENABLED === 'true',
      since: str(env.OBDX_NOTIFY_SINCE),
      channel: str(env.OBDX_NOTIFY_CHANNEL) ?? 'log',
      masafa: {
        baseUrl: str(env.MASAFA_BASE_URL) ?? 'https://rasaelV2.almasafa.ly',
        username: str(env.MASAFA_USERNAME),
        password: str(env.MASAFA_PASSWORD),
        senderId: str(env.MASAFA_SENDER_ID),
        timeoutMs: clamp(num(env.MASAFA_TIMEOUT_MS) ?? 15_000, 1_000, 120_000),
      },
      intervalMs: atLeast(num(env.OBDX_NOTIFY_INTERVAL_MS) ?? 10_000, 1_000),
      batchSize: clamp(num(env.OBDX_NOTIFY_BATCH_SIZE) ?? 50, 1, 500),
      maxAttempts: atLeast(num(env.OBDX_NOTIFY_MAX_ATTEMPTS) ?? 3, 1),
      retryDelayMs: atLeast(num(env.OBDX_NOTIFY_RETRY_DELAY_MS) ?? 300_000, 1_000),
      stuckAfterMs: atLeast(num(env.OBDX_NOTIFY_STUCK_MS) ?? 900_000, 60_000),
      texts: {
        UNDER_REVIEW: str(env.OBDX_SMS_TEXT_UNDER_REVIEW),
        BLOCKED: str(env.OBDX_SMS_TEXT_BLOCKED),
        ACCOUNT_OPENED: str(env.OBDX_SMS_TEXT_ACCOUNT_OPENED),
      },
      nadTexts: {
        NAD_OK: str(env.OBDX_SMS_TEXT_ACCOUNT_OPENED_NAD_OK),
        NAD_PHONE: str(env.OBDX_SMS_TEXT_ACCOUNT_OPENED_NAD_PHONE),
        NAD_FAILED: str(env.OBDX_SMS_TEXT_ACCOUNT_OPENED_NAD_FAILED),
      },
      nadWaitMs: clamp(num(env.OBDX_NOTIFY_NAD_WAIT_MS) ?? 1_800_000, 0, 86_400_000),
    },
    database: {
      type: env.DB_TYPE ?? 'sqlite',
      // Local default only outside production; production must configure explicitly.
      sqlitePath:
        str(env.DB_SQLITE_PATH) ??
        ((env.NODE_ENV ?? 'development') === 'production' ? undefined : './var/kyc-local.sqlite'),
      oracleUser: str(env.DB_ORACLE_USER),
      oraclePassword: str(env.DB_ORACLE_PASSWORD),
      oracleConnectString: str(env.DB_ORACLE_CONNECT_STRING),
      oraclePoolMax: num(env.DB_ORACLE_POOL_MAX),
      oracleSchema: str(env.DB_ORACLE_SCHEMA),
    },
  };
}
