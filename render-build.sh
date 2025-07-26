#!/bin/bash
set -e

echo "Starting frontend build..."
cd frontend
echo "Installing dependencies..."
npm install
echo "Building React app..."
npm run build
echo "Build complete!"