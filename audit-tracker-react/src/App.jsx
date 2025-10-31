import React, { useState, useEffect, useCallback } from 'react';
import Dashboard from './components/Dashboard';
import './App.css';

function App() {
  const [accounts, setAccounts] = useState([]);
  const [form, setForm] = useState({ name: '', key: '' });
  const [alert, setAlert] = useState(null);
  const [search, setSearch] = useState('');
  const [data, setData] = useState([]);
  const [loading, setLoading] = useState({ accounts: false, data: false, newAccount: false });
  const [error, setError] = useState(null);
  const [loadingAccounts, setLoadingAccounts] = useState(new Set());

  // Auto-dismiss alerts after 10 seconds
  useEffect(() => {
    if (alert) {
      const timer = setTimeout(() => {
        setAlert(null);
      }, 10000);
      return () => clearTimeout(timer);
    }
  }, [alert]);

  const fetchAccounts = useCallback(async () => {
    setLoading(prev => ({ ...prev, accounts: true }));
    setError(null);
    try {
      const res = await fetch('/api/accounts');
      if (!res.ok) throw new Error(`Failed to fetch accounts: ${res.status}`);
      const json = await res.json();
      const accountNames = Array.isArray(json.accounts)
        ? json.accounts
        : json.accounts && typeof json.accounts === 'object'
          ? Object.keys(json.accounts)
          : [];
      setAccounts(accountNames);
    } catch (err) {
      setError(`Error loading accounts: ${err.message}`);
      console.error('Failed to fetch accounts:', err);
    } finally {
      setLoading(prev => ({ ...prev, accounts: false }));
    }
  }, []);

  const fetchData = useCallback(async () => {
    setLoading(prev => ({ ...prev, data: true }));
    setError(null);
    try {
      const res = await fetch('/api/data');
      if (!res.ok) throw new Error(`Failed to fetch data: ${res.status}`);
      const json = await res.json();
      setData(json);
    } catch (err) {
      setError(`Error loading audit data: ${err.message}`);
      console.error('Failed to fetch data:', err);
    } finally {
      setLoading(prev => ({ ...prev, data: false }));
    }
  }, []);

  const fetchNewAccountData = useCallback(async (accountName) => {
    setLoadingAccounts(prev => new Set(prev).add(accountName));
    try {
      const res = await fetch(`/api/data/${encodeURIComponent(accountName)}`);
      if (!res.ok) throw new Error(`Failed to fetch data for ${accountName}: ${res.status}`);
      const newAccountData = await res.json();
      
      // Add new account data to existing data
      setData(prevData => [...prevData, ...newAccountData]);
    } catch (err) {
      console.error(`Failed to fetch data for ${accountName}:`, err);
      setError(`Error loading data for ${accountName}: ${err.message}`);
    } finally {
      setLoadingAccounts(prev => {
        const newSet = new Set(prev);
        newSet.delete(accountName);
        return newSet;
      });
    }
  }, []);

  useEffect(() => {
    fetchAccounts();
    fetchData();
  }, [fetchAccounts, fetchData]);

  const submitAccount = async (e) => {
    e.preventDefault();
    if (!form.name || !form.key) {
      setAlert({ type: 'error', msg: 'Both fields are required.' });
      return;
    }

    setLoading(prev => ({ ...prev, newAccount: true }));
    try {
      const res = await fetch('/api/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });

      if (res.status === 409) {
        const conflict = await res.json().catch(() => ({}));
        setAlert({ type: 'error', msg: conflict.error || 'API key already used by another account.' });
        return;
      }

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Failed to add account: ${res.status}`);
      }

      const accountName = form.name;
      setAlert({ type: 'success', msg: `Added account ${accountName}` });
      setForm({ name: '', key: '' });
      
      // Update accounts list first
      await fetchAccounts();
      
      // Then fetch data only for the new account
      await fetchNewAccountData(accountName);
    } catch (err) {
      setAlert({ type: 'error', msg: `Failed to add account: ${err.message}` });
    } finally {
      setLoading(prev => ({ ...prev, newAccount: false }));
    }
  };





  const isInitialLoading = loading.data;
  const isAddingAccount = loading.newAccount;

  return (
    <div className="container">
      <h1>Audit Progress Tracker</h1>

      {error && (
        <div role="alert" aria-live="assertive" className="alert error">
          {error}
        </div>
      )}

      <form onSubmit={submitAccount} className="account-form">
        <div className="form-field">
          <label htmlFor="account-name">Account Name</label>
          <input
            id="account-name"
            type="text"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            disabled={isAddingAccount}
          />
        </div>
        <div className="form-field">
          <label htmlFor="api-key">API Key</label>
          <input
            id="api-key"
            type="text"
            value={form.key}
            onChange={(e) => setForm({ ...form, key: e.target.value })}
            disabled={isAddingAccount}
          />
        </div>
        <button type="submit" disabled={isAddingAccount}>
          {isAddingAccount ? 'Adding Account...' : 'Add Account'}
        </button>
      </form>



      {alert && (
        <div role="alert" aria-live="assertive" className={`alert ${alert.type}`}>
          {alert.msg}
        </div>
      )}

      <div className="controls-section">
        <div className="form-field">
          <label htmlFor="filter-input">Filter by account</label>
          <input
            id="filter-input"
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            disabled={isInitialLoading}
          />
        </div>
        
        <button
          onClick={fetchData}
          disabled={isInitialLoading}
          className="refresh-button"
        >
          {isInitialLoading ? 'Refreshing...' : 'Refresh Data'}
        </button>
      </div>

      {isAddingAccount && (
        <div className="loading" role="status" aria-live="polite">
          Adding new account and loading its data...
        </div>
      )}

      <Dashboard
        data={data}
        search={search}
        loading={isInitialLoading}
        loadingAccounts={loadingAccounts}
      />
    </div>
  );
}

export default App;
