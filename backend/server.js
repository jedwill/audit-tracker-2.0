require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const axios = require('axios');
const path = require('path');
const basicAuth = require('express-basic-auth'); // <-- added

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
  unauthorizedResponse: (req) => 'Unauthorized: Please provide valid credentials'
});



// Load account data
function loadAccountData() {
  if (fs.existsSync(ACCOUNTS_FILE)) {
    return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf-8'));
  }
  return {};
}

// Save account data
function saveAccountData(data) {
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(data, null, 2));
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
      const dsRes = await makeApiCall("https://arc.tpgi.com/api/v1/datasources", {
        "api-key": apiKey,
        accept: "application/json"
      });
      datasources = dsRes.data.filter(ds => ds.dataSourceType?.title === "Manual Audit");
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
              "api-key": apiKey,
              accept: "application/json"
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
            setup: countByStatus("Set Up"),
            inProgress: countByStatus("In Progress"),
            underReview: countByStatus("Under Review"),
            complete: countByStatus("Complete"),
            lastUpdated: ds.updated?.split("T")[0] || "",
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
  const accountData = loadAccountData();
  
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
});

// Get audit data with concurrent processing and global timeout
app.get('/api/data', async (req, res) => {
  const accountData = loadAccountData();
  
  try {
    // Global timeout for entire operation (20 seconds max)
    const globalTimeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Global timeout - operation taking too long')), 20000)
    );
    
    // Process all accounts concurrently using the helper function
    const dataPromise = (async () => {
      const accountPromises = Object.entries(accountData).map(([accountName, apiKey]) =>
        fetchAccountData(accountName, apiKey)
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
    }
    
    res.status(500).json({ error: 'Failed to fetch audit data' });
  }
});

// Add account
app.post('/api/accounts', (req, res) => {
  const { name, key } = req.body;
  if (!name || !key) return res.status(400).json({ error: "Missing name or key" });

  const data = loadAccountData();
  data[name] = key;
  saveAccountData(data);
  res.json({ success: true });
});

// Delete account
app.delete('/api/accounts/:accountName', (req, res) => {
  const { accountName } = req.params;
  const decodedAccountName = decodeURIComponent(accountName);
  
  const data = loadAccountData();
  if (!data[decodedAccountName]) {
    return res.status(404).json({ error: 'Account not found' });
  }
  
  delete data[decodedAccountName];
  saveAccountData(data);
  
  // Clear cache for this account
  const dsKey = getCacheKey(decodedAccountName, 'datasources');
  cache.delete(dsKey);
  
  res.json({ success: true, message: `Account ${decodedAccountName} deleted` });
});

// Update account (for changing API key)
app.put('/api/accounts/:accountName', (req, res) => {
  const { accountName } = req.params;
  const { key } = req.body;
  const decodedAccountName = decodeURIComponent(accountName);
  
  if (!key) return res.status(400).json({ error: "Missing API key" });
  
  const data = loadAccountData();
  if (!data[decodedAccountName]) {
    return res.status(404).json({ error: 'Account not found' });
  }
  
  data[decodedAccountName] = key;
  saveAccountData(data);
  
  // Clear cache for this account so it fetches fresh data
  const dsKey = getCacheKey(decodedAccountName, 'datasources');
  cache.delete(dsKey);
  
  res.json({ success: true, message: `Account ${decodedAccountName} updated` });
});

// Get accounts
app.get('/api/accounts', (req, res) => {
  res.json(loadAccountData());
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

app.listen(PORT, () => {
  console.log(`Backend running on port ${PORT}`);
});