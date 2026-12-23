import { createRequire as __createRequire } from 'node:module'; import { fileURLToPath as __fileURLToPath } from 'node:url'; import { dirname as __pathDirname } from 'node:path'; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __pathDirname(__filename);
import{getDefaultFactory}from"./chunk-AQD7DI36.mjs";import{loadTursoLatestPrice,loadTursoPriceHistoryPage}from"./chunk-6GKKTTQV.mjs";import{OracleClientError,PriceFetchError,UnsupportedSymbolError,getAdminQueries}from"./chunk-CV44H7IB.mjs";import{BLOCKCHAIN_TO_CHAIN_ID,extractBaseSymbol,getActiveFeedsMap,getBlockchainByChainId,isUsdDenominatedFeedSymbol,matchesChainId}from"./chunk-WH37JT5M.mjs";import{getTursoPriceClient}from"./chunk-7VSIGFSC.mjs";import{createLogger,normalizeError}from"./chunk-UFCT3W2Q.mjs";var DEFAULT_TURSO_PRICE_POLICIES=[{policyKey:"__default__",resolution:"adaptive",priceChangeBps:25,deviationChangeBps:10,dataAgeChangeSeconds:300,confidenceChangeE4:500},...["BTC","ETH","SOL"].map(policyKey=>({policyKey,resolution:"full",priceChangeBps:25,deviationChangeBps:10,dataAgeChangeSeconds:300,confidenceChangeE4:500})),...["ADA","BNB","DOGE","LINK","XRP"].map(policyKey=>({policyKey,resolution:"adaptive",priceChangeBps:25,deviationChangeBps:10,dataAgeChangeSeconds:300,confidenceChangeE4:500})),...["CBBTC","CBETH","STETH","TBTC","WBTC","WSTETH","DAI","USDC","USDT"].map(policyKey=>({policyKey,resolution:"adaptive",priceChangeBps:5,deviationChangeBps:5,dataAgeChangeSeconds:300,confidenceChangeE4:500}))],FEED_REGISTRY_PUBLISH_FENCE_DDL=`CREATE TABLE IF NOT EXISTS feed_registry_publish_fences (
  registry_key TEXT PRIMARY KEY,
  generation INTEGER NOT NULL CHECK (generation >= 1)
)`,ddl=[`CREATE TABLE IF NOT EXISTS _insight_schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at_ms INTEGER NOT NULL
  )`,`CREATE TABLE IF NOT EXISTS persistence_policies (
    policy_key TEXT PRIMARY KEY,
    resolution TEXT NOT NULL CHECK (resolution IN ('full', 'adaptive')),
    price_change_bps INTEGER NOT NULL CHECK (price_change_bps BETWEEN 1 AND 100000),
    deviation_change_bps INTEGER NOT NULL CHECK (deviation_change_bps BETWEEN 1 AND 100000),
    data_age_change_seconds INTEGER NOT NULL CHECK (data_age_change_seconds BETWEEN 1 AND 2147483647),
    confidence_change_e4 INTEGER NOT NULL CHECK (confidence_change_e4 BETWEEN 1 AND 10000),
    updated_at_ms INTEGER NOT NULL
  )`,`CREATE TABLE IF NOT EXISTS persistence_state (
    provider TEXT NOT NULL,
    symbol TEXT NOT NULL,
    chain_id INTEGER NOT NULL CHECK (chain_id >= 0),
    last_snapshot_ms INTEGER NOT NULL,
    last_price_e8 TEXT NOT NULL,
    last_deviation_e4 INTEGER,
    last_data_age_seconds INTEGER,
    last_confidence_e4 INTEGER,
    last_is_success INTEGER NOT NULL CHECK (last_is_success IN (0, 1)),
    last_error_message TEXT,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (provider, symbol, chain_id)
  )`,`CREATE TABLE IF NOT EXISTS snapshot_slots (
    slot_ms INTEGER PRIMARY KEY,
    input_hash TEXT NOT NULL,
    raw_digest TEXT NOT NULL,
    canonical_payload TEXT NOT NULL,
    policy_version INTEGER NOT NULL,
    received_count INTEGER NOT NULL,
    candidate_count INTEGER NOT NULL,
    persisted_count INTEGER NOT NULL,
    summary_json TEXT NOT NULL,
    supabase_acknowledged_at_ms INTEGER,
    projection_attempts INTEGER NOT NULL DEFAULT 0,
    projection_last_error TEXT,
    projection_retry_after_ms INTEGER,
    projection_quarantined_at_ms INTEGER,
    created_at_ms INTEGER NOT NULL
  )`,`CREATE TABLE IF NOT EXISTS snapshot_ingest_leases (
    slot_ms INTEGER PRIMARY KEY,
    lease_id TEXT NOT NULL,
    lease_expires_at_ms INTEGER NOT NULL,
    trigger_source TEXT NOT NULL,
    completed_at_ms INTEGER,
    last_error TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`,`CREATE INDEX IF NOT EXISTS snapshot_ingest_leases_active_idx
    ON snapshot_ingest_leases(completed_at_ms, lease_expires_at_ms)`,`CREATE TABLE IF NOT EXISTS feed_registry_snapshots (
    registry_key TEXT PRIMARY KEY,
    version_hash TEXT NOT NULL,
    canonical_payload TEXT NOT NULL,
    feed_count INTEGER NOT NULL,
    published_at_ms INTEGER NOT NULL
  )`,`CREATE TABLE IF NOT EXISTS feed_registry_state (
    registry_key TEXT PRIMARY KEY,
    version_hash TEXT NOT NULL,
    feed_count INTEGER NOT NULL CHECK (feed_count BETWEEN 0 AND 10000),
    published_at_ms INTEGER NOT NULL CHECK (published_at_ms >= 0)
  )`,FEED_REGISTRY_PUBLISH_FENCE_DDL,`CREATE TABLE IF NOT EXISTS feed_registry (
    provider TEXT NOT NULL CHECK (length(trim(provider)) BETWEEN 1 AND 128),
    symbol TEXT NOT NULL CHECK (length(trim(symbol)) BETWEEN 1 AND 256),
    chain_id INTEGER NOT NULL CHECK (chain_id BETWEEN 0 AND 2147483647),
    feed_id TEXT,
    address TEXT NOT NULL CHECK (length(address) <= 1024),
    name TEXT NOT NULL CHECK (length(name) <= 1024),
    decimals INTEGER NOT NULL CHECK (decimals BETWEEN 0 AND 255),
    category TEXT NOT NULL CHECK (length(category) <= 128),
    is_active INTEGER NOT NULL CHECK (is_active IN (0, 1)),
    source TEXT NOT NULL CHECK (length(source) <= 256),
    metadata_json TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
    last_success_at TEXT,
    last_failure_at TEXT,
    deactivated_reason TEXT,
    deactivated_at TEXT,
    absent_discovery_runs INTEGER NOT NULL DEFAULT 0 CHECK (absent_discovery_runs >= 0),
    last_discovery_at TEXT,
    created_at TEXT,
    updated_at TEXT,
    PRIMARY KEY (provider, symbol, chain_id)
  )`,`CREATE INDEX IF NOT EXISTS feed_registry_active_provider_idx
    ON feed_registry(is_active, provider, symbol, chain_id)`,`CREATE TABLE IF NOT EXISTS price_snapshots (
    slot_ms INTEGER NOT NULL,
    snapshot_hour_ms INTEGER NOT NULL,
    provider TEXT NOT NULL,
    symbol TEXT NOT NULL,
    chain_id INTEGER NOT NULL CHECK (chain_id >= 0),
    price_e8 TEXT NOT NULL,
    consensus_price_e8 TEXT,
    deviation_e4 INTEGER,
    latency_ms INTEGER,
    data_age_seconds INTEGER,
    confidence_e4 INTEGER,
    is_success INTEGER NOT NULL CHECK (is_success IN (0, 1)),
    error_message TEXT,
    write_reason TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (slot_ms, provider, symbol, chain_id)
  )`,`CREATE INDEX IF NOT EXISTS price_snapshots_latest_idx
    ON price_snapshots(provider, symbol, chain_id, slot_ms DESC)`,`CREATE INDEX IF NOT EXISTS price_snapshots_symbol_history_idx
    ON price_snapshots(symbol, slot_ms DESC, provider, chain_id)`,`CREATE TABLE IF NOT EXISTS price_latest (
    provider TEXT NOT NULL,
    symbol TEXT NOT NULL,
    chain_id INTEGER NOT NULL CHECK (chain_id >= 0),
    slot_ms INTEGER NOT NULL,
    snapshot_hour_ms INTEGER NOT NULL,
    price_e8 TEXT NOT NULL,
    consensus_price_e8 TEXT,
    deviation_e4 INTEGER,
    latency_ms INTEGER,
    data_age_seconds INTEGER,
    confidence_e4 INTEGER,
    is_success INTEGER NOT NULL CHECK (is_success IN (0, 1)),
    error_message TEXT,
    write_reason TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (provider, symbol, chain_id)
  )`,`CREATE INDEX IF NOT EXISTS price_latest_symbol_idx
    ON price_latest(symbol, slot_ms DESC, provider, chain_id)`,`CREATE TABLE IF NOT EXISTS price_maintenance (
    task_key TEXT PRIMARY KEY,
    last_run_ms INTEGER NOT NULL
  )`,`CREATE INDEX IF NOT EXISTS snapshot_slots_pending_idx
    ON snapshot_slots(supabase_acknowledged_at_ms, projection_quarantined_at_ms, slot_ms)`,`CREATE TABLE IF NOT EXISTS settlement_market_watch (
    market_slug TEXT PRIMARY KEY,
    gamma_id TEXT NOT NULL,
    question TEXT NOT NULL,
    asset TEXT NOT NULL,
    window_seconds INTEGER NOT NULL CHECK (window_seconds BETWEEN 60 AND 604800),
    window_start_ms INTEGER NOT NULL,
    window_end_ms INTEGER NOT NULL,
    settlement_venue TEXT NOT NULL,
    resolution_source_url TEXT,
    closed INTEGER NOT NULL CHECK (closed IN (0, 1)),
    declared_outcome TEXT CHECK (declared_outcome IN ('Up', 'Down')),
    outcome_prices_json TEXT,
    first_seen_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`,`CREATE INDEX IF NOT EXISTS settlement_market_watch_window_idx
    ON settlement_market_watch(window_end_ms)`,`CREATE INDEX IF NOT EXISTS settlement_market_watch_closed_idx
    ON settlement_market_watch(closed, window_end_ms)`,`CREATE TABLE IF NOT EXISTS settlement_window_candles (
    market_slug TEXT NOT NULL,
    venue TEXT NOT NULL,
    interval_seconds INTEGER NOT NULL,
    bucket_ts INTEGER NOT NULL,
    open TEXT NOT NULL,
    high TEXT NOT NULL,
    low TEXT NOT NULL,
    close TEXT NOT NULL,
    volume TEXT,
    rights_scope TEXT NOT NULL,
    delivery_policy TEXT NOT NULL,
    collected_at_ms INTEGER NOT NULL,
    PRIMARY KEY (market_slug, venue, interval_seconds, bucket_ts)
  )`,`CREATE INDEX IF NOT EXISTS settlement_window_candles_market_idx
    ON settlement_window_candles(market_slug, bucket_ts)`,`CREATE TABLE IF NOT EXISTS settlement_evidence_packs (
    market_slug TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL,
    canonical_payload TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    uid TEXT,
    attester TEXT,
    signature TEXT,
    grade TEXT NOT NULL CHECK (grade IN ('consistent', 'inconsistent', 'insufficient_data')),
    created_at_ms INTEGER NOT NULL
  )`,`CREATE TABLE IF NOT EXISTS price_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    symbol TEXT NOT NULL,
    chain TEXT,
    price_e8 TEXT NOT NULL,
    timestamp_ms INTEGER NOT NULL,
    confidence_e4 INTEGER,
    source TEXT,
    created_at_ms INTEGER NOT NULL,
    ttl_ms INTEGER NOT NULL,
    failure_mode TEXT,
    signal_vector_json TEXT,
    decimals INTEGER,
    verification_json TEXT,
    ingestion_timestamp_ms INTEGER,
    metadata_fallback INTEGER CHECK (metadata_fallback IN (0, 1))
  )`,`CREATE INDEX IF NOT EXISTS price_records_latest_idx
    ON price_records(provider, symbol, chain, timestamp_ms DESC)`,`CREATE INDEX IF NOT EXISTS price_records_ttl_idx
    ON price_records(ttl_ms)`,`CREATE INDEX IF NOT EXISTS price_records_timestamp_idx
    ON price_records(timestamp_ms DESC)`,`CREATE TABLE IF NOT EXISTS feed_cadence_baselines (
    provider TEXT NOT NULL,
    symbol TEXT NOT NULL,
    chain_id INTEGER NOT NULL CHECK (chain_id >= 0),
    p90_seconds INTEGER,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (provider, symbol, chain_id)
  )`,`CREATE INDEX IF NOT EXISTS feed_cadence_baselines_symbol_idx
    ON feed_cadence_baselines(symbol)`],migrationStatements={3:["ALTER TABLE snapshot_slots ADD COLUMN projection_attempts INTEGER NOT NULL DEFAULT 0","ALTER TABLE snapshot_slots ADD COLUMN projection_last_error TEXT","ALTER TABLE snapshot_slots ADD COLUMN projection_retry_after_ms INTEGER","ALTER TABLE snapshot_slots ADD COLUMN projection_quarantined_at_ms INTEGER","CREATE INDEX IF NOT EXISTS snapshot_slots_pending_retry_idx ON snapshot_slots(supabase_acknowledged_at_ms, projection_quarantined_at_ms, projection_retry_after_ms, slot_ms)"],4:[`CREATE TABLE IF NOT EXISTS snapshot_ingest_leases (
      slot_ms INTEGER PRIMARY KEY,
      lease_id TEXT NOT NULL,
      lease_expires_at_ms INTEGER NOT NULL,
      trigger_source TEXT NOT NULL,
      completed_at_ms INTEGER,
      last_error TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )`,"CREATE INDEX IF NOT EXISTS snapshot_ingest_leases_active_idx ON snapshot_ingest_leases(completed_at_ms, lease_expires_at_ms)"],5:[`CREATE TABLE IF NOT EXISTS feed_registry_snapshots (
      registry_key TEXT PRIMARY KEY,
      version_hash TEXT NOT NULL,
      canonical_payload TEXT NOT NULL,
      feed_count INTEGER NOT NULL,
      published_at_ms INTEGER NOT NULL
    )`],6:[`CREATE TABLE IF NOT EXISTS settlement_market_watch (
      market_slug TEXT PRIMARY KEY,
      gamma_id TEXT NOT NULL,
      question TEXT NOT NULL,
      asset TEXT NOT NULL,
      window_seconds INTEGER NOT NULL CHECK (window_seconds BETWEEN 60 AND 604800),
      window_start_ms INTEGER NOT NULL,
      window_end_ms INTEGER NOT NULL,
      settlement_venue TEXT NOT NULL,
      resolution_source_url TEXT,
      closed INTEGER NOT NULL CHECK (closed IN (0, 1)),
      declared_outcome TEXT CHECK (declared_outcome IN ('Up', 'Down')),
      outcome_prices_json TEXT,
      first_seen_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )`,"CREATE INDEX IF NOT EXISTS settlement_market_watch_window_idx ON settlement_market_watch(window_end_ms)","CREATE INDEX IF NOT EXISTS settlement_market_watch_closed_idx ON settlement_market_watch(closed, window_end_ms)",`CREATE TABLE IF NOT EXISTS settlement_window_candles (
      market_slug TEXT NOT NULL,
      venue TEXT NOT NULL,
      interval_seconds INTEGER NOT NULL,
      bucket_ts INTEGER NOT NULL,
      open TEXT NOT NULL,
      high TEXT NOT NULL,
      low TEXT NOT NULL,
      close TEXT NOT NULL,
      volume TEXT,
      rights_scope TEXT NOT NULL,
      delivery_policy TEXT NOT NULL,
      collected_at_ms INTEGER NOT NULL,
      PRIMARY KEY (market_slug, venue, interval_seconds, bucket_ts)
    )`,"CREATE INDEX IF NOT EXISTS settlement_window_candles_market_idx ON settlement_window_candles(market_slug, bucket_ts)",`CREATE TABLE IF NOT EXISTS settlement_evidence_packs (
      market_slug TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      canonical_payload TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      uid TEXT,
      attester TEXT,
      signature TEXT,
      grade TEXT NOT NULL CHECK (grade IN ('consistent', 'inconsistent', 'insufficient_data')),
      created_at_ms INTEGER NOT NULL
    )`],7:[`CREATE TABLE IF NOT EXISTS price_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      symbol TEXT NOT NULL,
      chain TEXT,
      price_e8 TEXT NOT NULL,
      timestamp_ms INTEGER NOT NULL,
      confidence_e4 INTEGER,
      source TEXT,
      created_at_ms INTEGER NOT NULL,
      ttl_ms INTEGER NOT NULL,
      failure_mode TEXT,
      signal_vector_json TEXT,
      decimals INTEGER,
      verification_json TEXT,
      ingestion_timestamp_ms INTEGER,
      metadata_fallback INTEGER CHECK (metadata_fallback IN (0, 1))
    )`,"CREATE INDEX IF NOT EXISTS price_records_latest_idx ON price_records(provider, symbol, chain, timestamp_ms DESC)","CREATE INDEX IF NOT EXISTS price_records_ttl_idx ON price_records(ttl_ms)","CREATE INDEX IF NOT EXISTS price_records_timestamp_idx ON price_records(timestamp_ms DESC)"],8:[`CREATE TABLE IF NOT EXISTS feed_cadence_baselines (
      provider TEXT NOT NULL,
      symbol TEXT NOT NULL,
      chain_id INTEGER NOT NULL CHECK (chain_id >= 0),
      p90_seconds INTEGER,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (provider, symbol, chain_id)
    )`,"CREATE INDEX IF NOT EXISTS feed_cadence_baselines_symbol_idx ON feed_cadence_baselines(symbol)"],9:[`CREATE TABLE IF NOT EXISTS persistence_policies (
      policy_key TEXT PRIMARY KEY,
      resolution TEXT NOT NULL CHECK (resolution IN ('full', 'adaptive')),
      price_change_bps INTEGER NOT NULL CHECK (price_change_bps BETWEEN 1 AND 100000),
      deviation_change_bps INTEGER NOT NULL CHECK (deviation_change_bps BETWEEN 1 AND 100000),
      data_age_change_seconds INTEGER NOT NULL CHECK (data_age_change_seconds BETWEEN 1 AND 2147483647),
      confidence_change_e4 INTEGER NOT NULL CHECK (confidence_change_e4 BETWEEN 1 AND 10000),
      updated_at_ms INTEGER NOT NULL
    )`,`UPDATE persistence_policies
     SET resolution='adaptive',
         price_change_bps=CASE
           WHEN policy_key IN ('CBBTC','CBETH','STETH','TBTC','WBTC','WSTETH') THEN 5
           ELSE 25
         END,
         deviation_change_bps=CASE
           WHEN policy_key IN ('CBBTC','CBETH','STETH','TBTC','WBTC','WSTETH') THEN 5
           ELSE 10
         END,
         data_age_change_seconds=300,
         confidence_change_e4=500,
         updated_at_ms=CAST(strftime('%s','now') AS INTEGER) * 1000
     WHERE policy_key IN (
       'ADA','BNB','CBBTC','CBETH','DOGE','LINK',
       'STETH','TBTC','WBTC','WSTETH','XRP'
     )`],10:[`UPDATE persistence_policies
     SET resolution='adaptive',
         price_change_bps=5,
         deviation_change_bps=5,
         data_age_change_seconds=300,
         confidence_change_e4=500,
         updated_at_ms=CAST(strftime('%s','now') AS INTEGER) * 1000
     WHERE policy_key IN ('DAI','USDC','USDT')`],11:[`CREATE TABLE IF NOT EXISTS feed_registry_state (
      registry_key TEXT PRIMARY KEY,
      version_hash TEXT NOT NULL,
      feed_count INTEGER NOT NULL CHECK (feed_count BETWEEN 0 AND 10000),
      published_at_ms INTEGER NOT NULL CHECK (published_at_ms >= 0)
    )`,`CREATE TABLE IF NOT EXISTS feed_registry (
      provider TEXT NOT NULL CHECK (length(trim(provider)) BETWEEN 1 AND 128),
      symbol TEXT NOT NULL CHECK (length(trim(symbol)) BETWEEN 1 AND 256),
      chain_id INTEGER NOT NULL CHECK (chain_id BETWEEN 0 AND 2147483647),
      feed_id TEXT,
      address TEXT NOT NULL CHECK (length(address) <= 1024),
      name TEXT NOT NULL CHECK (length(name) <= 1024),
      decimals INTEGER NOT NULL CHECK (decimals BETWEEN 0 AND 255),
      category TEXT NOT NULL CHECK (length(category) <= 128),
      is_active INTEGER NOT NULL CHECK (is_active IN (0, 1)),
      source TEXT NOT NULL CHECK (length(source) <= 256),
      metadata_json TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
      last_success_at TEXT,
      last_failure_at TEXT,
      deactivated_reason TEXT,
      deactivated_at TEXT,
      absent_discovery_runs INTEGER NOT NULL DEFAULT 0 CHECK (absent_discovery_runs >= 0),
      last_discovery_at TEXT,
      created_at TEXT,
      updated_at TEXT,
      PRIMARY KEY (provider, symbol, chain_id)
    )`,"CREATE INDEX IF NOT EXISTS feed_registry_active_provider_idx ON feed_registry(is_active, provider, symbol, chain_id)"]},initializedClients=new WeakSet;async function applyAdditiveMigration(client,statements){for(let statement of statements)try{await client.execute(statement)}catch(error){let sql=typeof statement=="string"?statement:statement.sql,message=error instanceof Error?error.message:String(error);if(/^ALTER TABLE\s+snapshot_slots\s+ADD COLUMN/i.test(sql)&&/duplicate column name/i.test(message))continue;throw error}}async function ensureTursoPriceSchema(client,nowMs=Date.now()){if(initializedClients.has(client))return;let versionResult,initialized=!1;try{versionResult=await client.execute("SELECT max(version) AS version FROM _insight_schema_migrations")}catch(error){let message=error instanceof Error?error.message:String(error);if(!/no such table|does not exist/i.test(message))throw error;await client.batch(ddl,"write"),initialized=!0,versionResult=await client.execute("SELECT max(version) AS version FROM _insight_schema_migrations")}let rawVersion=versionResult.rows[0]?.version,version=rawVersion==null?0:Number(rawVersion);if(!Number.isInteger(version)||version>11)throw new Error("Turso price schema version is unsupported");if(version===11){await client.execute(FEED_REGISTRY_PUBLISH_FENCE_DDL),initializedClients.add(client);return}if(!initialized&&version>0)for(let migration=version+1;migration<=11;migration++){let statements=migrationStatements[migration];statements?.length&&await applyAdditiveMigration(client,statements)}await client.batch(ddl,"write");let seedStatements=DEFAULT_TURSO_PRICE_POLICIES.map(policy=>({sql:`INSERT OR IGNORE INTO persistence_policies(
      policy_key,resolution,price_change_bps,deviation_change_bps,
      data_age_change_seconds,confidence_change_e4,updated_at_ms
    ) VALUES(?,?,?,?,?,?,?)`,args:[policy.policyKey,policy.resolution,policy.priceChangeBps,policy.deviationChangeBps,policy.dataAgeChangeSeconds,policy.confidenceChangeE4,nowMs]}));seedStatements.push({sql:`INSERT INTO _insight_schema_migrations(version,applied_at_ms) VALUES(?,?)
      ON CONFLICT(version) DO UPDATE SET applied_at_ms=excluded.applied_at_ms`,args:[11,nowMs]}),await client.batch(seedStatements,"write"),initializedClients.add(client)}var logger=createLogger("oracle-storage"),storageConfig={enabled:!0,defaultExpirationHours:24},MAX_ORACLE_HISTORY_ROWS=1e4;function supportsPricePersistence(provider){return provider!=="chainlink"&&provider!=="api3"}function shouldUseDatabase(){return typeof window>"u"&&storageConfig.enabled}function snapshotToPriceData(row,source,requestedChain){if(typeof row.snapshot_ts!="string"||typeof row.provider!="string"||typeof row.symbol!="string")return null;let price=Number(row.price),snapshotTimestamp=Date.parse(row.snapshot_ts);if(!Number.isFinite(price)||price<=0||!Number.isFinite(snapshotTimestamp))return null;let confidence=row.confidence===null?void 0:Number(row.confidence),dataAgeSeconds=row.data_age_seconds===null?null:Number(row.data_age_seconds),chainId=Number(row.chain_id),timestamp=dataAgeSeconds!==null&&Number.isFinite(dataAgeSeconds)&&dataAgeSeconds>=0?snapshotTimestamp-dataAgeSeconds*1e3:snapshotTimestamp;return{provider:row.provider,symbol:row.symbol,chain:requestedChain??getBlockchainByChainId(chainId),price,timestamp,ingestionTimestamp:snapshotTimestamp,confidence:Number.isFinite(confidence)?confidence:void 0,source}}async function readLatestTursoPrice(provider,symbol,chain){let client=getTursoPriceClient();return await ensureTursoPriceSchema(client),loadTursoLatestPrice(client,{provider,symbol:symbol.toUpperCase(),chainId:chain?BLOCKCHAIN_TO_CHAIN_ID[chain]??0:void 0,successOnly:!0})}async function getLatestPriceSnapshotFromDatabase(provider,symbol,chain){if(!shouldUseDatabase())return null;try{let latest=await readLatestTursoPrice(provider,symbol,chain);return latest?snapshotToPriceData(latest,"price_snapshots",chain):null}catch(error){return logger.error("Failed to read latest price snapshot from Turso",normalizeError(error)),null}}async function getPriceFromDatabase(provider,symbol,chain){if(!shouldUseDatabase())return null;try{let latest=await readLatestTursoPrice(provider,symbol,chain);return latest?snapshotToPriceData(latest,"price_latest",chain):null}catch(error){return logger.error("Failed to read latest price from Turso",normalizeError(error)),null}}async function getHistoricalPricesFromDatabase(provider,symbol,chain,period){if(!shouldUseDatabase()||!Number.isSafeInteger(period)||period<1)return null;try{let endTime=Date.now(),startTime=endTime-period*60*60*1e3,limit=Math.min(Math.ceil(period*4),MAX_ORACLE_HISTORY_ROWS),client=getTursoPriceClient();await ensureTursoPriceSchema(client);let prices=(await loadTursoPriceHistoryPage(client,startTime,endTime,{providers:[provider],symbol:symbol.toUpperCase(),chainId:chain?BLOCKCHAIN_TO_CHAIN_ID[chain]??0:void 0,successOnly:!0,ascending:!0,limit})).map(row=>snapshotToPriceData(row,"price_snapshots",chain)).filter(price=>price!==null);return prices.length>0?prices:null}catch(error){return logger.error("Failed to read historical price snapshots from Turso",normalizeError(error)),null}}var logger2=createLogger("databaseOperations"),DB_CACHE_TTL_MS={dia:3e4,supra:3e4,twap:3e4},DEFAULT_DB_CACHE_TTL_MS=3e4;function getDbCacheTtlMs(provider){return DB_CACHE_TTL_MS[provider]??DEFAULT_DB_CACHE_TTL_MS}function getPriceDataAgeMs(priceData){let refTime=priceData.ingestionTimestamp??priceData.timestamp;return!refTime||refTime<=0?Number.POSITIVE_INFINITY:Math.max(0,Date.now()-refTime)}function requiresStrictDirectFreshness(provider,chain){return provider==="supra"&&chain==="monad"}function isDbPriceStale(priceData,provider,chain){if(getPriceDataAgeMs(priceData)>getDbCacheTtlMs(provider))return!0;if(requiresStrictDirectFreshness(provider,chain)){let sourceAgeMs=Date.now()-priceData.timestamp;return!Number.isFinite(sourceAgeMs)||sourceAgeMs>1800*1e3}return!1}function selectNewestFallbackPrice(staleRecord,latestSnapshot){if(!staleRecord)return latestSnapshot;if(!latestSnapshot)return staleRecord;let recordTime=staleRecord.ingestionTimestamp??staleRecord.timestamp;return(latestSnapshot.ingestionTimestamp??latestSnapshot.timestamp)>recordTime?latestSnapshot:staleRecord}function getOracleClient(provider){return getDefaultFactory().getClient(provider)}function getTargetChainId(chain,defaultChain){return BLOCKCHAIN_TO_CHAIN_ID[chain||defaultChain]??0}function findUsdDenominatedFeed(feedsMap,baseSymbol,chainId){let upperCasedMatch=null;for(let feed of feedsMap.values())if(!(feed.symbol.toUpperCase()!==baseSymbol||!matchesChainId(feed,chainId))){if(feed.symbol!==feed.symbol.toUpperCase())return feed;upperCasedMatch||(upperCasedMatch=feed)}if(upperCasedMatch)return upperCasedMatch;let upperCasedPair=null,pairPrefix=`${baseSymbol}/`;for(let feed of feedsMap.values())if(!(!feed.symbol.toUpperCase().startsWith(pairPrefix)||!matchesChainId(feed,chainId))&&isUsdDenominatedFeedSymbol(feed.symbol)){if(feed.symbol!==feed.symbol.toUpperCase())return feed;upperCasedPair||(upperCasedPair=feed)}return upperCasedPair}async function checkSymbolActive(provider,baseSymbol,chainId,targetChain,exactFeedSymbol){let feedsMap=await getActiveFeedsMap(provider).catch(()=>new Map);if(feedsMap.size===0){let client=getOracleClient(provider),supported=exactFeedSymbol?extractBaseSymbol(exactFeedSymbol).toUpperCase()===baseSymbol&&isUsdDenominatedFeedSymbol(exactFeedSymbol):client.isSymbolSupported(baseSymbol,targetChain);return{supported,activeFeeds:[],matchedSymbol:supported&&exactFeedSymbol?exactFeedSymbol:null}}let activeFeeds=Array.from(feedsMap.values());if(exactFeedSymbol){let exactMatch=activeFeeds.find(feed=>feed.symbol===exactFeedSymbol&&matchesChainId(feed,chainId)&&extractBaseSymbol(feed.symbol).toUpperCase()===baseSymbol&&isUsdDenominatedFeedSymbol(feed.symbol));return exactMatch?{supported:!0,activeFeeds:[],matchedSymbol:exactMatch.symbol}:{supported:!1,activeFeeds,matchedSymbol:null}}let matchedSymbol=findUsdDenominatedFeed(feedsMap,baseSymbol,chainId)?.symbol??null;return matchedSymbol?{supported:!0,activeFeeds:[],matchedSymbol}:(await getOracleClient(provider)).isSymbolSupported(baseSymbol,targetChain)?{supported:!0,activeFeeds:[],matchedSymbol:null}:{supported:!1,activeFeeds,matchedSymbol:null}}function getSupportedSymbolsForError(activeFeeds,chainId,clientFallback){if(activeFeeds.length>0){let symbols=new Set;for(let feed of activeFeeds)matchesChainId(feed,chainId)&&symbols.add(extractBaseSymbol(feed.symbol).toUpperCase());return Array.from(symbols).sort()}return clientFallback()}async function recordFeedHealthResult(provider,baseSymbol,chain,isSuccess){try{let queries=getAdminQueries(),chainId=getTargetChainId(chain,getOracleClient(provider).getDefaultChain()),feedsMap=await getActiveFeedsMap(provider),matchedFeed=findUsdDenominatedFeed(feedsMap,baseSymbol,chainId);if(!matchedFeed)return;await queries.updateFeedHealth(provider,matchedFeed.symbol,matchedFeed.chain_id,isSuccess)}catch(err){logger2.warn("Failed to record feed health result",err instanceof Error?err:void 0)}}async function fetchPriceWithDatabase(provider,symbol,chain,useDatabase,forceRefresh=!1,signal,exactFeedSymbol,storageOptions={}){let baseSymbol=extractBaseSymbol(symbol).toUpperCase(),shouldRecordFeedHealth=storageOptions.recordFeedHealth!==!1;try{let client=await getOracleClient(provider),targetChain=chain??client.getDefaultChain(),chainId=getTargetChainId(targetChain,client.getDefaultChain()),{supported,activeFeeds,matchedSymbol}=await checkSymbolActive(provider,baseSymbol,chainId,targetChain,exactFeedSymbol);if(!supported){let supportedSymbols=getSupportedSymbolsForError(activeFeeds,chainId,()=>client.getSupportedSymbols());throw UnsupportedSymbolError.create(baseSymbol,supportedSymbols,provider)}let fetchSymbol=baseSymbol;matchedSymbol&&provider==="redstone"&&(fetchSymbol=matchedSymbol);let staleDbPrice=null;if(!forceRefresh&&useDatabase&&shouldUseDatabase()&&supportsPricePersistence(provider)){let dbPrice=await getPriceFromDatabase(provider,fetchSymbol,targetChain);if(dbPrice){if(!isDbPriceStale(dbPrice,provider,targetChain))return dbPrice;staleDbPrice=dbPrice}}forceRefresh&&"clearCache"in client&&typeof client.clearCache=="function"&&client.clearCache();try{let livePrice=await client.getPrice(fetchSymbol,targetChain,{signal});return!forceRefresh&&shouldRecordFeedHealth&&await recordFeedHealthResult(provider,baseSymbol,chain,!0),livePrice}catch(liveError){let canUseSnapshotFallback=!requiresStrictDirectFreshness(provider,targetChain)&&(supportsPricePersistence(provider)||storageOptions.allowSnapshotFallback===!0),latestSnapshot=!forceRefresh&&useDatabase&&shouldUseDatabase()&&canUseSnapshotFallback?await getLatestPriceSnapshotFromDatabase(provider,fetchSymbol,targetChain):null,fallbackPrice=selectNewestFallbackPrice(staleDbPrice,latestSnapshot);if(fallbackPrice&&!requiresStrictDirectFreshness(provider,targetChain))return shouldRecordFeedHealth&&await recordFeedHealthResult(provider,baseSymbol,chain,!1),logger2.warn("Live price refresh failed; serving latest durable fallback",{provider,symbol:baseSymbol,source:fallbackPrice.source??"price_snapshots",error:liveError instanceof Error?liveError.message:String(liveError)}),fallbackPrice;throw liveError}}catch(error){throw!(error instanceof UnsupportedSymbolError)&&!forceRefresh&&shouldRecordFeedHealth&&await recordFeedHealthResult(provider,baseSymbol,chain,!1),error instanceof PriceFetchError||error instanceof OracleClientError||error instanceof UnsupportedSymbolError?error:new PriceFetchError(`Failed to fetch price for ${baseSymbol} from ${provider}`,{provider,symbol:baseSymbol,chain,retryable:!0},error instanceof Error?error:void 0)}}async function fetchHistoricalPricesWithDatabase(provider,symbol,chain,period,useDatabase,forceRefresh=!1,signal){let baseSymbol=extractBaseSymbol(symbol).toUpperCase();try{let client=await getOracleClient(provider),targetChain=chain??client.getDefaultChain(),chainId=getTargetChainId(targetChain,client.getDefaultChain()),{supported,activeFeeds,matchedSymbol}=await checkSymbolActive(provider,baseSymbol,chainId,targetChain);if(!supported){let supportedSymbols=getSupportedSymbolsForError(activeFeeds,chainId,()=>client.getSupportedSymbols());throw UnsupportedSymbolError.create(baseSymbol,supportedSymbols,provider)}forceRefresh&&"clearCache"in client&&typeof client.clearCache=="function"&&client.clearCache();let fetchSymbol=baseSymbol;if(matchedSymbol&&provider==="redstone"&&(fetchSymbol=matchedSymbol),useDatabase&&shouldUseDatabase()){let dbPrices=await getHistoricalPricesFromDatabase(provider,fetchSymbol,targetChain,period);if(dbPrices&&dbPrices.length>0)return dbPrices}return await client.getHistoricalPrices(fetchSymbol,targetChain,period,{signal})}catch(error){throw error instanceof PriceFetchError||error instanceof OracleClientError||error instanceof UnsupportedSymbolError?error:new PriceFetchError(`Failed to fetch historical prices for ${baseSymbol} from ${provider}`,{provider,symbol:baseSymbol,chain,timestamp:Date.now(),retryable:!0},error instanceof Error?error:void 0)}}export{ensureTursoPriceSchema,fetchPriceWithDatabase,fetchHistoricalPricesWithDatabase};
