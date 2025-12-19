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

app.use(cors());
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
async function makeApiCall(url, headers, maxRetries = 1) {
  const circuitKey = new URL(url).pathname;

  // Check circuit breaker
  if (isCircuitOpen(circuitKey)) {
    throw new Error(`Circuit breaker open for ${circuitKey} - API temporarily unavailable`);
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await axios.get(url, {
        headers,
        timeout: 3000 // Reduced to 3 seconds for faster failure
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
    const batchSize = 2; // Reduced batch size for better control
    const results = [];
    const maxProcessingTime = 15000; // Maximum 15 seconds total per account
    const startTime = Date.now();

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
          let components = getCachedData(compKey);

          if (!components) {
            // Use Promise.race to enforce a hard timeout per datasource
            const timeoutPromise = new Promise((_, reject) =>
              setTimeout(() => reject(new Error('Hard timeout exceeded')), 4000)
            );

            const apiPromise = makeApiCall(`https://arc.tpgi.com/api/v1/components/${ds.id}/component-progress`, {
              'api-key': apiKey,
              accept: 'application/json'
            });

            const compRes = await Promise.race([apiPromise, timeoutPromise]);
            components = Array.isArray(compRes.data) ? compRes.data : compRes.data.components || [];
            setCachedData(compKey, components);
          }

          const countByStatus = (status) => components.filter(c => c.componentStatus === status).length;

          return {
            account: accountName,
            accountID: ds.accountID,
            auditID: ds.id,
            auditTitle: ds.title,
            total: components.length,
            setup: countByStatus('Set Up'),
            inProgress: countByStatus('In Progress'),
            underReview: countByStatus('Under Review'),
            complete: countByStatus('Complete'),
            lastUpdated: ds.updated?.split('T')[0] || ''
          };
        } catch (e) {
          console.log(`Skipping slow datasource ${accountName}/${ds.id}: ${e.message}`);
          // Return a placeholder for skipped datasources
          return {
            account: accountName,
            accountID: ds.accountID || 'unknown',
            auditID: ds.id,
            auditTitle: `${ds.title || 'Unknown Audit'} (Skipped - Slow Response)`,
            total: 0,
            setup: 0,
            inProgress: 0,
            underReview: 0,
            complete: 0,
            lastUpdated: 'Skipped',
            skipped: true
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

    try {
      const results = await fetchAccountData(decodedAccountName, accountData[decodedAccountName]);
      res.json(results);
    } catch (e) {
      console.error(`Error fetching data for ${decodedAccountName}:`, e.message);
      res.status(500).json({ error: 'Failed to fetch audit data for account' });
    }
  } catch (error) {
    console.error('Error loading account list:', error.message);
    res.status(500).json({ error: 'Failed to load account list' });
  }
});

// Get audit data with concurrent processing and global timeout
app.get('/api/data', async (req, res) => {
  try {
    const accountData = await loadAccountData();

    // Global timeout for entire operation (20 seconds max)
    const globalTimeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Global timeout - operation taking too long')), 20000)
    );

    // Process all accounts concurrently using the helper function
    const dataPromise = (async () => {
      const accountPromises = Object.entries(accountData).map(([name, apiKey]) =>
        fetchAccountData(name, apiKey)
      );

      const allAccountResults = await Promise.all(accountPromises);
      return allAccountResults.flat(); // Flatten the nested arrays
    })();

    const allRows = await Promise.race([dataPromise, globalTimeout]);
    res.json(allRows);
  } catch (e) {
    console.error('Error in /api/data:', e.message);

    // If it's a timeout, return partial data from cache
    if (e.message.includes('timeout')) {
      console.log('Returning cached data due to timeout');
      const cachedRows = [];

      // Attempt to load accounts to inspect cached entries. If this fails, fall through to generic error.
      try {
        const accountData = await loadAccountData();
        for (const [accountName] of Object.entries(accountData)) {
          const dsKey = getCacheKey(accountName, 'datasources');
          const cachedDatasources = getCachedData(dsKey);
          if (cachedDatasources) {
            cachedRows.push({
              account: accountName,
              accountID: 'cached',
              auditID: 'cached',
              auditTitle: 'Cached Data (API Slow)',
              total: cachedDatasources.length,
              setup: 0,
              inProgress: 0,
              underReview: 0,
              complete: 0,
              lastUpdated: 'Cached',
              cached: true
            });
          }
        }
        return res.json(cachedRows);
      } catch {
        // fall through to generic error below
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
