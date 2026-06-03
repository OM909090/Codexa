/**
 * Monaco Editor Configuration
 * 
 * ROOT CAUSE FIX: @monaco-editor/react fetches Monaco from CDN by default.
 * In Tauri's webview, CDN fetches fail silently due to CSP/network isolation.
 * This file configures the loader to use the locally bundled monaco-editor package.
 */

import { loader } from '@monaco-editor/react'
import * as monaco from 'monaco-editor'

// CRITICAL: Use locally bundled Monaco instead of CDN fetch
loader.config({ monaco })

// Export for use in components
export { loader }
