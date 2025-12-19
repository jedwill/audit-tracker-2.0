require('dotenv').config();

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const axios = require('axios');
const path = require('path');
const basicAuth = require('express-basic-auth');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 5000;
const ACCOUNTS_FILE = path.join(__dirname, 'account_data.json');

const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);

const corsOptions = {
  origin: allowedOrigins.length ? allowedOrigins : true,
  credentials: true
};

app.use(cors(corsOptions));
app.use(express.json());

// Basic Auth Middleware - only for non-API routes
const basicAuthMiddleware = basicAuth({
  users: {
    [process.env.BASIC_USER || 'admin']: process.env.BASIC_PASS || 'changeme'
  },
  challenge: true,
  realm: 'Audit Tracker',
  unauthorizedResponse: () => 'Unauthorized: Please provide valid credentials'
});

app.use('/api/accounts', basicAuthMiddleware);

// Database configuration
const DB_ENABLED = !!process.env.DATABASE_URL;
let pool;

if (DB_ENABLED) {
  const poolConfig = {
    connectionString: process.env.DATABASE_URL
  };

  if (!process.env.DATABASE_URL.includes('localhost')) {
    poolConfig.ssl = { rejectUnauthorized: false };
  }

  pool = new Pool(poolConfig);
}

function loadAccountsFromFile() {
  if (fs.existsSync(ACCOUNTS_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf-8'));
    } catch (error) {
      console.error('Failed to parse account data file:', error.message);
      return {};
    }
  }
  return {};
}

function saveAccountsToFile(data) {
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(data, null, 2));
}

async function loadAccountData() {
  if (!DB_ENABLED) {
    return loadAccountsFromFile();
  }

  const result = await pool.query(
    'SELECT account_name, api_key FROM accounts ORDER BY account_name ASC'
  );
  return result.rows.reduce((acc, row) => {
    acc[row.account_name] = row.api_key;
    return acc;
  }, {});
}

async function getAccountApiKey(accountName) {
  if (!DB_ENABLED) {
    const data = loadAccountsFromFile();
    return data[accountName];
  }

  const result = await pool.query(
    'SELECT api_key FROM accounts WHERE account_name = $1',
    [accountName]
  );
  return result.rows[0]?.api_key;
}

async function upsertAccount(accountName, apiKey) {
  if (!DB_ENABLED) {
    const data = loadAccountsFromFile();
    data[accountName] = apiKey;
    saveAccountsToFile(data);
    return;
  }

  await pool.query(
    `INSERT INTO accounts (account_name, api_key)
     VALUES ($1, $2)
     ON CONFLICT (account_name)
     DO UPDATE SET api_key = EXCLUDED.api_key, updated_at = NOW()`,
    [accountName, apiKey]
  );
}

async function removeAccount(accountName) {
  if (!DB_ENABLED) {
    const data = loadAccountsFromFile();
    if (!data[accountName]) {
      return false;
    }
    delete data[accountName];
    saveAccountsToFile(data);
    return true;
  }

  const result = await pool.query(
    'DELETE FROM accounts WHERE account_name = $1',
    [accountName]
  );
  return result.rowCount > 0;
}

async function findAccountByApiKey(apiKey) {
  if (!apiKey) return null;

  if (!DB_ENABLED) {
    const data = loadAccountsFromFile();
    for (const [name, storedKey] of Object.entries(data)) {
      if (storedKey === apiKey) {
        return name;
      }
    }
    return null;
  }

  const result = await pool.query(
    'SELECT account_name FROM accounts WHERE api_key = $1 LIMIT 1',
    [apiKey]
  );
  return result.rows[0]?.account_name || null;
}

async function ensureAccountsTable() {
  if (!DB_ENABLED) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      account_name TEXT PRIMARY KEY,
      api_key TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

async function ensureAuditMetricsTable() {
  if (!DB_ENABLED) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS audit_metrics (
      account_name TEXT NOT NULL,
      audit_id TEXT NOT NULL,
      audit_title TEXT,
      account_id TEXT,
      total INTEGER,
      setup INTEGER,
      in_progress INTEGER,
      under_review INTEGER,
      complete INTEGER,
      last_updated DATE,
      synced_at TIMESTAMPTZ DEFAULT NOW(),
      raw_counts JSONB,
      PRIMARY KEY (account_name, audit_id)
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_audit_metrics_account_sync
      ON audit_metrics (account_name, synced_at DESC)
  `);
}

async function migrateAccountsFromFile() {
  if (!DB_ENABLED || !fs.existsSync(ACCOUNTS_FILE)) return;

  const data = loadAccountsFromFile();
  if (!Object.keys(data).length) return;

  const { rows } = await pool.query('SELECT COUNT(*)::int AS count FROM accounts');
  if (rows[0].count > 0) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [accountName, apiKey] of Object.entries(data)) {
      await client.query(
        `INSERT INTO accounts (account_name, api_key)
         VALUES ($1, $2)
         ON CONFLICT (account_name)
         DO UPDATE SET api_key = EXCLUDED.api_key, updated_at = NOW()`,
        [accountName, apiKey]
      );
    }
    await client.query('COMMIT');
    console.log(`Migrated ${Object.keys(data).length} account(s) from JSON to Postgres`);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to migrate account data from JSON:', error.message);
    throw error;
  } finally {
    client.release();
  }
}

// Cache for API responses (5 minute TTL)
const cache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const REQUEST_TIMEOUT_MS = parseInt(process.env.API_REQUEST_TIMEOUT || '15000', 10);
const COMPONENT_TIMEOUT_MS = parseInt(process.env.COMPONENT_TIMEOUT || '15000', 10);
const ACCOUNT_PROCESSING_BUDGET_MS = parseInt(process.env.ACCOUNT_PROCESSING_BUDGET || '60000', 10);
const MAX_RETRIES = parseInt(process.env.API_MAX_RETRIES || '3', 10);
const DEBUG_COUNTS = process.env.DEBUG_COMPONENT_COUNTS === 'true';
const COMPONENT_BATCH_SIZE = Math.max(1, parseInt(process.env.COMPONENT_BATCH_SIZE || '1', 10));
const PERSISTED_DATA_TTL_MINUTES = parseInt(process.env.PERSISTED_DATA_TTL_MINUTES || '60', 10);
const PERSISTED_DATA_TTL_MS = PERSISTED_DATA_TTL_MINUTES > 0 ? PERSISTED_DATA_TTL_MINUTES * 60 * 1000 : 0;

const STATUS_ALIASES = {
  setup: ['setup', 'set_up', 'queued', 'ready', 'readytosetup'],
  inprogress: ['inprogress', 'progress', 'working', 'started', 'inflight'],
  underreview: ['underreview', 'review', 'awaitingreview', 'qa', 'qualityassurance'],
  complete: ['complete', 'completed', 'done', 'finished', 'closed']
};

const TRUTHY_VALUES = new Set(['1', 'true', 'yes', 'y']);

const parseForceRefresh = (value) => TRUTHY_VALUES.has((value || '').toString().toLowerCase());

// Circuit breaker for API calls
const circuitBreaker = new Map();
const CIRCUIT_BREAKER_THRESHOLD = 2; // failures before opening circuit (reduced)
const CIRCUIT_BREAKER_TIMEOUT = 60 * 1000; // 60 seconds before trying again

function getCacheKey(accountName, endpoint) {
  return `${accountName}:${endpoint}`;
}

function getCachedData(key) {
  const cached = cache.get(key);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data;
  }
  return null;
}

function setCachedData(key, data) {
  cache.set(key, { data, timestamp: Date.now() });
}

// Helper function to check circuit breaker
function isCircuitOpen(key) {
  const circuit = circuitBreaker.get(key);
  if (!circuit) return false;

  if (circuit.failures >= CIRCUIT_BREAKER_THRESHOLD) {
    if (Date.now() - circuit.lastFailure < CIRCUIT_BREAKER_TIMEOUT) {
      return true; // Circuit is open
    } else {
      // Reset circuit after timeout
      circuitBreaker.delete(key);
      return false;
    }
  }
  return false;
}

// Helper function to record circuit breaker failure
function recordFailure(key) {
  const circuit = circuitBreaker.get(key) || { failures: 0, lastFailure: 0 };
  circuit.failures++;
  circuit.lastFailure = Date.now();
  circuitBreaker.set(key, circuit);
}

// Helper function to record circuit breaker success
function recordSuccess(key) {
  circuitBreaker.delete(key);
}

// Helper function to make API calls with aggressive timeout handling
async function makeApiCall(url, headers, maxRetries = MAX_RETRIES) {
  const circuitKey = new URL(url).pathname;

  // Check circuit breaker
  if (isCircuitOpen(circuitKey)) {
    throw new Error(`Circuit breaker open for ${circuitKey} - API temporarily unavailable`);
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await axios.get(url, {
        headers,
        timeout: REQUEST_TIMEOUT_MS
      });

      // Record success
      recordSuccess(circuitKey);
      return response;
    } catch (error) {
      // Record failure
      recordFailure(circuitKey);

      if (attempt === maxRetries) {
        throw error;
      }

      // Shorter retry delay
      const delay = 500;
      console.log(`API call failed (attempt ${attempt}/${maxRetries}), retrying in ${delay}ms...`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

// Helper function to fetch data for a single account
const normalizeStatusKey = (value = '') =>
  value.toString().toLowerCase().replace(/\s+/g, '');

const getCanonicalStatus = (key) => {
  if (!key) return null;
  for (const [canonical, aliases] of Object.entries(STATUS_ALIASES)) {
    if (canonical === key || aliases.includes(key)) {
      return canonical;
    }
  }
  return null;
};

function formatDate(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().split('T')[0];
}

function formatTimestamp(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString();
}

function mapMetricRow(row) {
  return {
    account: row.account_name,
    accountID: row.account_id,
    auditID: row.audit_id,
    auditTitle: row.audit_title,
    total: row.total ?? 0,
    setup: row.setup ?? 0,
    inProgress: row.in_progress ?? 0,
    underReview: row.under_review ?? 0,
    complete: row.complete ?? 0,
    lastUpdated: formatDate(row.last_updated),
    syncedAt: formatTimestamp(row.synced_at)
  };
}

function filterMetricsByDate(metrics, updatedAfter) {
  if (!updatedAfter) return metrics;
  const cutoff = updatedAfter.getTime();

  return metrics.filter((metric) => {
    if (!metric.lastUpdated) return false;
    const time = Date.parse(metric.lastUpdated);
    return !Number.isNaN(time) && time >= cutoff;
  });
}

async function loadPersistedAuditData(accountName) {
  if (!DB_ENABLED) {
    return { rows: null, fresh: false, lastSynced: null };
  }

  const { rows } = await pool.query(
    `SELECT account_name, account_id, audit_id, audit_title, total, setup, in_progress,
            under_review, complete, last_updated, synced_at
       FROM audit_metrics
      WHERE account_name = $1`,
    [accountName]
  );

  if (!rows.length) {
    return { rows: null, fresh: false, lastSynced: null };
  }

  let latestSynced = null;
  const mapped = rows.map((row) => {
    const syncedAt = row.synced_at ? new Date(row.synced_at) : null;
    if (syncedAt && (!latestSynced || syncedAt > latestSynced)) {
      latestSynced = syncedAt;
    }
    return mapMetricRow(row);
  });

  const fresh =
    PERSISTED_DATA_TTL_MS === 0
      ? true
      : latestSynced
        ? Date.now() - latestSynced.getTime() <= PERSISTED_DATA_TTL_MS
        : false;

  return { rows: mapped, fresh, lastSynced: latestSynced };
}

async function saveAuditMetrics(accountName, metrics) {
  if (!DB_ENABLED) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query('DELETE FROM audit_metrics WHERE account_name = $1', [accountName]);

    if (metrics.length) {
      const insertText = `
        INSERT INTO audit_metrics (
          account_name,
          audit_id,
          audit_title,
          account_id,
          total,
          setup,
          in_progress,
          under_review,
          complete,
          last_updated,
          synced_at,
          raw_counts
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12
        )
        ON CONFLICT (account_name, audit_id)
        DO UPDATE SET
          audit_title = EXCLUDED.audit_title,
          account_id = EXCLUDED.account_id,
          total = EXCLUDED.total,
          setup = EXCLUDED.setup,
          in_progress = EXCLUDED.in_progress,
          under_review = EXCLUDED.under_review,
          complete = EXCLUDED.complete,
          last_updated = EXCLUDED.last_updated,
          synced_at = EXCLUDED.synced_at,
          raw_counts = EXCLUDED.raw_counts
      `;

      for (const metric of metrics) {
        const rawCounts = {
          total: metric.total ?? 0,
          setup: metric.setup ?? 0,
          inProgress: metric.inProgress ?? 0,
          underReview: metric.underReview ?? 0,
          complete: metric.complete ?? 0
        };

        const sanitizedLastUpdated =
          metric.lastUpdated &&
          !['Skipped', 'Cached', ''].includes(metric.lastUpdated)
            ? metric.lastUpdated
            : null;

        const syncedAtValue = metric.syncedAt || new Date().toISOString();

        await client.query(insertText, [
          accountName,
          metric.auditID,
          metric.auditTitle,
          metric.accountID,
          metric.total ?? 0,
          metric.setup ?? 0,
          metric.inProgress ?? 0,
          metric.underReview ?? 0,
          metric.complete ?? 0,
          sanitizedLastUpdated,
          syncedAtValue,
          rawCounts
        ]);
      }
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(`Failed to persist metrics for ${accountName}:`, error.message);
    throw error;
  } finally {
    client.release();
  }
}

async function fetchAccountData(accountName, apiKey) {
  try {
    // Check cache for datasources
    const dsKey = getCacheKey(accountName, 'datasources');
    let datasources = getCachedData(dsKey);

    if (!datasources) {
      const dsRes = await makeApiCall('https://arc.tpgi.com/api/v1/datasources', {
        'api-key': apiKey,
        accept: 'application/json'
      });
      datasources = dsRes.data.filter(ds => ds.dataSourceType?.title === 'Manual Audit');
      setCachedData(dsKey, datasources);
    }

    // Process datasources with aggressive timeout handling
    const batchSize = COMPONENT_BATCH_SIZE;
    const results = [];
    const maxProcessingTime = ACCOUNT_PROCESSING_BUDGET_MS;
    const startTime = Date.now();
    const syncTimestamp = new Date().toISOString();

    for (let i = 0; i < datasources.length; i += batchSize) {
      // Check if we've exceeded max processing time
      if (Date.now() - startTime > maxProcessingTime) {
        console.log(`Stopping processing for ${accountName} - max time exceeded`);
        break;
      }

      const batch = datasources.slice(i, i + batchSize);

      const batchPromises = batch.map(async (ds) => {
        try {
          // Check cache for component progress
          const compKey = getCacheKey(accountName, `components:${ds.id}`);
          const cachedComponentData = getCachedData(compKey);

          const baseCounts = {
            setup: 0,
            inprogress: 0,
            underreview: 0,
            complete: 0
          };

          let components = [];
          let fallbackCounts = { ...baseCounts };

          if (cachedComponentData) {
            if (Array.isArray(cachedComponentData)) {
              components = cachedComponentData;
            } else {
              components = Array.isArray(cachedComponentData.components)
                ? cachedComponentData.components
                : [];
              fallbackCounts = {
                ...fallbackCounts,
                ...(cachedComponentData.fallbackCounts || {})
              };
            }
          }

          let compRes = null;

          if (!cachedComponentData || (!components.length && Object.values(fallbackCounts).every((v) => v === 0))) {
            // Use Promise.race to enforce a hard timeout per datasource
            const timeoutPromise = new Promise((_, reject) =>
              setTimeout(() => reject(new Error('Hard timeout exceeded')), COMPONENT_TIMEOUT_MS)
            );

            const apiPromise = makeApiCall(
              `https://arc.tpgi.com/api/v1/components/${ds.id}/component-progress`,
              {
                'api-key': apiKey,
                accept: 'application/json'
              }
            );

            compRes = await Promise.race([apiPromise, timeoutPromise]);
            components = Array.isArray(compRes.data) ? compRes.data : compRes.data.components || [];
            if (DEBUG_COUNTS) {
              console.log('Component response keys', {
                account: accountName,
                auditId: ds.id,
                keys: compRes && compRes.data ? Object.keys(compRes.data) : null,
                type: Array.isArray(compRes.data) ? 'array' : typeof compRes.data
              });
            }

            const countsSource =
              compRes.data?.componentStatusCounts ||
              compRes.data?.statusCounts ||
              compRes.data?.statusSummary ||
              compRes.data?.counts ||
              {};

            for (const [key, value] of Object.entries(countsSource)) {
              const canonical = getCanonicalStatus(normalizeStatusKey(key));
              if (typeof value === 'number' && canonical) {
                fallbackCounts[canonical] = value;
              }
            }

            setCachedData(compKey, { components, fallbackCounts });
          }

          if (!components.length && Object.values(fallbackCounts).every((v) => v === 0)) {
            const debugPayload = DEBUG_COUNTS
              ? {
                  account: accountName,
                  auditId: ds.id,
                  url: `https://arc.tpgi.com/api/v1/components/${ds.id}/component-progress`,
                  fallbackKeys: fallbackCounts ? Object.keys(fallbackCounts) : [],
                  cached: !!cachedComponentData
                }
              : null;
            console.log('No component progress data received', debugPayload || ds.id);
          }

          const fallbackCountsSource =
            Array.isArray(components) && components.length
              ? null
              : compRes?.data?.componentStatusCounts ||
                compRes?.data?.statusCounts ||
                compRes?.data?.statusSummary ||
                compRes?.data?.counts ||
                null;

          if (fallbackCountsSource) {
            for (const [key, value] of Object.entries(fallbackCountsSource)) {
              const canonical = getCanonicalStatus(normalizeStatusKey(key));
              if (typeof value === 'number' && canonical) {
                fallbackCounts[canonical] = value;
              }
            }
          }

          const extractStatus = (component) => {
            const candidates = [
              component.componentStatus,
              component.componentStatusTitle,
              component.componentStatusName,
              component.status,
              component.statusName,
              component.statusTitle,
              component.progressStatus,
              component.progressStatusTitle,
              component.progressStatusName
            ];

            for (const value of candidates) {
              const normalized = normalizeStatusKey(value);
              const canonical = getCanonicalStatus(normalized);
              if (canonical) return canonical;
            }

            return '';
          };

          const countByStatus = (status) => {
            const target = getCanonicalStatus(normalizeStatusKey(status));
            if (!target) return 0;

            if (components.length) {
              return components.filter((c) => extractStatus(c) === target).length;
            }

            return fallbackCounts[target] || 0;
          };

          const totalComponents = components.length
            ? components.length
            : Object.values(fallbackCounts).reduce((sum, count) => sum + count, 0);

          if (!components.length && totalComponents === 0 && process.env.DEBUG_COMPONENT_COUNTS === 'true') {
            console.log('Component data missing for datasource', {
              account: accountName,
              auditId: ds.id,
              fallbackCounts,
              cached: !!cachedComponentData
            });
          }

          return {
            account: accountName,
            accountID: ds.accountID,
            auditID: ds.id,
            auditTitle: ds.title,
            total: totalComponents,
            setup: countByStatus('Set Up'),
            inProgress: countByStatus('In Progress'),
            underReview: countByStatus('Under Review'),
            complete: countByStatus('Complete'),
            lastUpdated: ds.updated?.split('T')[0] || '',
            syncedAt: syncTimestamp
          };
        } catch (e) {
          console.log(`Skipping slow datasource ${accountName}/${ds.id}: ${e.message}`);
          // Return a placeholder with neutral values so the UI stays consistent
          return {
            account: accountName,
            accountID: ds.accountID || 'unknown',
            auditID: ds.id,
            auditTitle: ds.title || 'Unknown Audit',
            total: 0,
            setup: 0,
            inProgress: 0,
            underReview: 0,
            complete: 0,
            lastUpdated: ds.updated?.split('T')[0] || '',
            syncedAt: syncTimestamp
          };
        }
      });

      const batchResults = await Promise.all(batchPromises);
      results.push(...batchResults);

      // No delay between batches - process as fast as possible
    }

    return results;
  } catch (e) {
    console.error(`Failed to get datasources for ${accountName}: ${e.message}`);
    return []; // Return empty array for failed account
  }
}

async function getAccountMetrics(accountName, apiKey, options = {}) {
  const { forceRefresh = false, updatedAfter = null } = options;

  let persisted = { rows: null, fresh: false, lastSynced: null };
  if (!forceRefresh) {
    persisted = await loadPersistedAuditData(accountName);
    if (persisted.rows && persisted.fresh) {
      const filteredPersisted = filterMetricsByDate(persisted.rows, updatedAfter);
      return { data: filteredPersisted, source: 'db', lastSynced: persisted.lastSynced };
    }
  } else if (DB_ENABLED) {
    persisted = await loadPersistedAuditData(accountName);
  }

  try {
    const freshData = await fetchAccountData(accountName, apiKey);

    if (DB_ENABLED) {
      await saveAuditMetrics(accountName, freshData);
    }

    const filteredFresh = filterMetricsByDate(freshData, updatedAfter);

    if (filteredFresh.length || !freshData.length) {
      return { data: filteredFresh, source: 'api', lastSynced: new Date() };
    }

    if (persisted.rows) {
      const filteredPersisted = filterMetricsByDate(persisted.rows, updatedAfter);
      return { data: filteredPersisted, source: 'db-stale', lastSynced: persisted.lastSynced };
    }

    return { data: filteredFresh, source: 'api-empty', lastSynced: new Date() };
  } catch (error) {
    console.error(`Error fetching data for ${accountName}:`, error.message);

    if (persisted.rows) {
      const filteredPersisted = filterMetricsByDate(persisted.rows, updatedAfter);
      return { data: filteredPersisted, source: 'db-stale', lastSynced: persisted.lastSynced, error };
    }

    throw error;
  }
}

// Get audit data for a specific account
app.get('/api/data/:accountName', async (req, res) => {
  const { accountName } = req.params;
  const decodedAccountName = decodeURIComponent(accountName);

  try {
    const accountData = await loadAccountData();

    if (!accountData[decodedAccountName]) {
      return res.status(404).json({
        error: 'Account not found',
        requested: decodedAccountName,
        available: Object.keys(accountData)
      });
    }

    const forceRefresh = parseForceRefresh(req.query.refresh);
    const updatedAfter = req.query.updatedAfter
      ? new Date(req.query.updatedAfter)
      : null;

    const options = {
      forceRefresh,
      updatedAfter: updatedAfter && !Number.isNaN(updatedAfter.getTime()) ? updatedAfter : null
    };

    const metrics = await getAccountMetrics(decodedAccountName, accountData[decodedAccountName], options);

    res.json(metrics.data);
  } catch (error) {
    console.error('Error loading account list:', error.message);
    res.status(500).json({ error: 'Failed to load account list' });
  }
});

// Get audit data with concurrent processing and global timeout
app.get('/api/data', async (req, res) => {
  const forceRefresh = parseForceRefresh(req.query.refresh);
  const updatedAfter = req.query.updatedAfter
    ? new Date(req.query.updatedAfter)
    : null;
  const filterDate =
    updatedAfter && !Number.isNaN(updatedAfter.getTime()) ? updatedAfter : null;

  try {
    const accountData = await loadAccountData();
    const entries = Object.entries(accountData);

    const accountPromises = entries.map(async ([name, apiKey]) => {
      const metrics = await getAccountMetrics(name, apiKey, {
        forceRefresh,
        updatedAfter: filterDate
      });
      return metrics.data;
    });

    const allResults = await Promise.all(accountPromises);
    res.json(allResults.flat());
  } catch (error) {
    console.error('Error in /api/data:', error.message);

    if (DB_ENABLED) {
      try {
        const accountData = await loadAccountData();
        const fallbackPromises = Object.keys(accountData).map(async (name) => {
          const persisted = await loadPersistedAuditData(name);
          const rows = persisted.rows || [];
          return filterMetricsByDate(rows, filterDate);
        });
        const fallbackResults = await Promise.all(fallbackPromises);
        return res.json(fallbackResults.flat());
      } catch (fallbackError) {
        console.error('Failed to load persisted audit data:', fallbackError.message);
      }
    }

    res.status(500).json({ error: 'Failed to fetch audit data' });
  }
});

// Add account
app.post('/api/accounts', async (req, res) => {
  const { name, key } = req.body;
  if (!name || !key) return res.status(400).json({ error: 'Missing name or key' });

  try {
    const existingAccountWithKey = await findAccountByApiKey(key);
    if (existingAccountWithKey && existingAccountWithKey !== name) {
      return res.status(409).json({
        error: `API key already used by: ${existingAccountWithKey}`
      });
    }

    await upsertAccount(name, key);
    cache.delete(getCacheKey(name, 'datasources'));
    res.json({ success: true });
  } catch (error) {
    console.error('Error saving account:', error.message);
    res.status(500).json({ error: 'Failed to save account' });
  }
});

// Delete account
app.delete('/api/accounts/:accountName', async (req, res) => {
  const { accountName } = req.params;
  const decodedAccountName = decodeURIComponent(accountName);

  try {
    const removed = await removeAccount(decodedAccountName);
    if (!removed) {
      return res.status(404).json({ error: 'Account not found' });
    }

    const dsKey = getCacheKey(decodedAccountName, 'datasources');
    cache.delete(dsKey);

    res.json({ success: true, message: `Account ${decodedAccountName} deleted` });
  } catch (error) {
    console.error('Error deleting account:', error.message);
    res.status(500).json({ error: 'Failed to delete account' });
  }
});

// Update account (for changing API key)
app.put('/api/accounts/:accountName', async (req, res) => {
  const { accountName } = req.params;
  const { key } = req.body;
  const decodedAccountName = decodeURIComponent(accountName);

  if (!key) return res.status(400).json({ error: 'Missing API key' });

  try {
    const existing = await getAccountApiKey(decodedAccountName);
    if (!existing) {
      return res.status(404).json({ error: 'Account not found' });
    }

    const duplicateOwner = await findAccountByApiKey(key);
    if (duplicateOwner && duplicateOwner !== decodedAccountName) {
      return res.status(409).json({
        error: `API key already used by: ${duplicateOwner}`
      });
    }

    await upsertAccount(decodedAccountName, key);

    const dsKey = getCacheKey(decodedAccountName, 'datasources');
    cache.delete(dsKey);

    res.json({ success: true, message: `Account ${decodedAccountName} updated` });
  } catch (error) {
    console.error('Error updating account:', error.message);
    res.status(500).json({ error: 'Failed to update account' });
  }
});

// Get accounts
app.get('/api/accounts', async (req, res) => {
  try {
    const accounts = await loadAccountData();
    res.json({ accounts: Object.keys(accounts) });
  } catch (error) {
    console.error('Error loading accounts:', error.message);
    res.status(500).json({ error: 'Failed to load accounts' });
  }
});

// Debug endpoint to check auth config (remove after testing)
app.get('/debug-auth', (req, res) => {
  res.json({
    user: process.env.BASIC_USER || 'not set',
    passLength: process.env.BASIC_PASS ? process.env.BASIC_PASS.length : 0,
    hasPass: !!process.env.BASIC_PASS
  });
});

// Logout endpoint - clears browser auth and redirects
app.get('/logout-redirect', (req, res) => {
  res.status(401).set('WWW-Authenticate', 'Basic realm="Audit Tracker"').send('Logged out');
});

// Auth check endpoint with basic auth
app.get('/auth-check', basicAuthMiddleware, (req, res) => {
  // Redirect back to frontend after successful auth
  const redirectUrl = req.query.redirect || process.env.FRONTEND_URL || 'http://localhost:5173';
  const urlWithAuth = new URL(redirectUrl);
  urlWithAuth.searchParams.set('auth', 'success');
  res.redirect(urlWithAuth.toString());
});

// Simple API status endpoint
app.get('/', (req, res) => {
  res.json({
    message: 'Audit Tracker API is running',
    status: 'healthy',
    timestamp: new Date().toISOString()
  });
});

async function initDatabase() {
  if (!DB_ENABLED) {
    console.log(`DATABASE_URL not set. Using JSON file at ${ACCOUNTS_FILE} for account storage.`);
    return;
  }

  try {
    await ensureAccountsTable();
    await ensureAuditMetricsTable();
    await migrateAccountsFromFile();
  } catch (error) {
    console.error('Database initialization failed:', error.message);
    throw error;
  }
}

async function startServer() {
  try {
    await initDatabase();
    app.listen(PORT, () => {
      console.log(`Backend running on port ${PORT}`);
      console.log(DB_ENABLED ? 'Using Postgres for account storage' : 'Using local JSON file for account storage');
    });
  } catch (error) {
    console.error('Failed to start server:', error.message);
    process.exit(1);
  }
}

startServer();
