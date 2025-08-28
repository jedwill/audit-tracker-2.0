import React, { useMemo, useState } from 'react';
import './Dashboard.css';

const Dashboard = ({ data, search, loading, loadingAccounts }) => {
  const [sortConfig, setSortConfig] = useState({ key: null, direction: 'asc' });

  // Memoize filtered data to avoid recalculating on every render
  const filtered = useMemo(() => {
    if (!data || data.length === 0) return [];
    
    return data.filter(row =>
      row.account.toLowerCase().includes(search.toLowerCase())
    );
  }, [data, search]);

  // Memoize sorted and filtered data
  const sortedData = useMemo(() => {
    if (!sortConfig.key) return filtered;
    
    return [...filtered].sort((a, b) => {
      const aValue = a[sortConfig.key];
      const bValue = b[sortConfig.key];
      
      // Handle date sorting for lastUpdated column
      if (sortConfig.key === 'lastUpdated') {
        const aDate = new Date(aValue || '1900-01-01');
        const bDate = new Date(bValue || '1900-01-01');
        
        if (sortConfig.direction === 'asc') {
          return aDate - bDate;
        } else {
          return bDate - aDate;
        }
      }
      
      // Handle other columns (string/number sorting)
      if (aValue < bValue) {
        return sortConfig.direction === 'asc' ? -1 : 1;
      }
      if (aValue > bValue) {
        return sortConfig.direction === 'asc' ? 1 : -1;
      }
      return 0;
    });
  }, [filtered, sortConfig]);

  // Memoize column headers to avoid recalculating
  const columns = useMemo(() => {
    return Object.keys(filtered[0] || {});
  }, [filtered]);

  const handleSort = (columnKey) => {
    setSortConfig(prevConfig => ({
      key: columnKey,
      direction: prevConfig.key === columnKey && prevConfig.direction === 'asc' ? 'desc' : 'asc'
    }));
  };

  // const getSortAriaLabel = (columnKey) => {
  //   if (sortConfig.key === columnKey) {
  //     return `Sort by ${columnKey} ${sortConfig.direction === 'asc' ? 'descending' : 'ascending'}`;
  //   }
  //   return `Sort by ${columnKey} ascending`;
  // };

  const getSortIcon = (columnKey) => {
    if (sortConfig.key !== columnKey) {
      return '↑↓'; // Unsorted
    }
    return sortConfig.direction === 'asc' ? '↑' : '↓';
  };

  if (loading) {
    return (
      <div className="dashboard-loading" role="status" aria-live="polite">
        <p>Loading audit data...</p>
      </div>
    );
  }

  if (!data || data.length === 0) {
    return (
      <div className="dashboard-empty" role="status">
        <p>No audit data available. Add some accounts to get started.</p>
      </div>
    );
  }

  if (filtered.length === 0) {
    return (
      <div className="dashboard-empty" role="status">
        <p>No results found for "{search}". Try a different search term.</p>
      </div>
    );
  }

  return (
    <div className="dashboard-container">
      <div className="dashboard-stats" role="status">
        <p>Showing {filtered.length} of {data.length} audit{data.length !== 1 ? 's' : ''}</p>
        {loadingAccounts && loadingAccounts.size > 0 && (
          <p className="loading-accounts">
            Loading data for: {Array.from(loadingAccounts).join(', ')}
          </p>
        )}
      </div>
      
      <table className="dashboard-table">
        <thead>
          <tr>
            {columns.map((col) => (
              <th
                key={col}
                scope="col"
                aria-sort={
                  col === 'lastUpdated' && sortConfig.key === col
                    ? (sortConfig.direction === 'asc' ? 'ascending' : 'descending')
                    : col === 'lastUpdated' ? 'none' : undefined
                }
              >
                {col === 'lastUpdated' ? (
                  <button
                    className="sort-button"
                    onClick={() => handleSort(col)}
                  >
                    <span className="column-text">
                      {col.charAt(0).toUpperCase() + col.slice(1).replace(/([A-Z])/g, ' $1')}
                    </span>
                    <span className="sort-icon" aria-hidden="true">
                      {getSortIcon(col)}
                    </span>
                  </button>
                ) : (
                  col.charAt(0).toUpperCase() + col.slice(1).replace(/([A-Z])/g, ' $1')
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sortedData.map((row, idx) => (
            <tr key={`${row.account}-${row.auditID}-${idx}`}>
              {columns.map((col) => (
                <td key={col}>{row[col]}</td>
              ))}
            </tr>
          ))}
          {loadingAccounts && loadingAccounts.size > 0 && (
            <tr className="loading-row">
              <td colSpan={columns.length} className="loading-cell">
                <div className="account-loading">
                  <span>Loading new account data...</span>
                  <div className="loading-spinner"></div>
                </div>
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
};

export default Dashboard;