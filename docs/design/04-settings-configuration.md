# 04 — Settings & Configuration Redesign

**Status:** Draft
**Date:** 2026-06-26
**Scope:** Full redesign of the Settings UI — layout, components, state, validation, marketplace

---

## Table of Contents

1. [Current State Analysis](#1-current-state-analysis)
2. [New Design Vision](#2-new-design-vision)
3. [Settings Architecture](#3-settings-architecture)
4. [Form Components](#4-form-components)
5. [Model Picker](#5-model-picker)
6. [Voice Settings](#6-voice-settings)
7. [MCP Marketplace](#7-mcp-marketplace)
8. [Search Settings](#8-search-settings)
9. [Import/Export](#9-importexport)
10. [Validation & Feedback](#10-validation--feedback)
11. [Dangerous Actions](#11-dangerous-actions)
12. [Implementation Plan](#12-implementation-plan)

---

## 1. Current State Analysis

### What Works

- **Zod-validated schema** (`src/shared/settings.ts:1-127`) — Single source of truth for all settings types. Every field has defaults and validation.
- **Live patching** — `patchProvider`, `patchAppearance`, `patchVoice` helpers do shallow merges on state. State shape mirrors the Zod schema exactly.
- **IPC round-trip save** — `window.codexa.saveSettings(settings)` returns the persisted version, ensuring renderer and disk stay in sync.
- **MCP Marketplace** (`McpMarketplace.tsx`) — Fully functional conversational search + auto-setup flow with streaming sub-agent progress. Animated cards, confirm prompts, install approval. The best-designed part of the current settings.
- **MCP Server management** (`McpSettings.tsx`) — Live status dots, enable/disable/connect/disconnect, inline edit, add new server.
- **Voice profile picker** — Merges canonical Kokoro list with live server voices, so it works before first TTS startup.
- **Appearance** — Accent color picker and glass toggle exist.

### What's Broken / Dated

| Issue | Location | Impact |
|-------|----------|--------|
| **No navigation** — all settings are stacked vertically in one long scroll | `Settings.tsx:68-287` | User scrolls past 7 sections to find what they need. No URL anchoring. |
| **Inconsistent save points** — "Save settings" button in Provider, "Save voice settings" in Voice, no save button in Appearance (changes apply live) | `Settings.tsx:130,220` | Confusing UX — some settings save instantly, others require explicit save. |
| **MCP servers + Marketplace are split** — McpSettings is a separate component below Marketplace, not integrated | `Settings.tsx:256-258` | Two separate MCP sections in the same scroll. Confusing relationship. |
| **No model picker** — model fields are raw text inputs with no autocomplete, no pricing info, no capability hints | `Settings.tsx:82-84` | User must know the exact model ID. No discovery. |
| **Raw number inputs for temperature** — no slider, no visual feedback, user can type 999 | `Settings.tsx:116-127` | Poor UX, no guardrails. |
| **Boolean selects** — `select` with on/off options instead of toggles | `Settings.tsx:153-161,174-191` | Feels like a web form from 2015. |
| **No search** — no way to find a specific setting | — | As settings grow, discoverability degrades. |
| **No import/export** — settings live only in `{userData}/settings.json` | — | No backup, no sharing, no migration. |
| **No live preview** for voice — user must save, then test | `Settings.tsx:207-218` | Friction loop: change → save → test → change again. |
| **Usage section is a data dump** — raw token counts with no context | `Settings.tsx:260-273` | Not actionable. No cost estimate, no history. |
| **set-hint is unstyled** — `p.set-hint` has no dedicated CSS rules in `dashboard.css` | — | Falls back to default paragraph styling. |
| **Island mode is a separate card** with two buttons and no explanation | `Settings.tsx:227-247` | Under-utilized section. |

### Design Debt Summary

The current implementation is a **flat list of cards** — functional but not navigable, not searchable, and not discoverable. The MCP Marketplace is the only section with modern patterns (animated cards, progress streaming, confirm prompts). Everything else is basic form inputs with a single global save button.

---

## 2. New Design Vision

### Guiding Principles

1. **Tabbed sidebar** — Settings becomes a two-panel layout: left sidebar for navigation, right panel for content. Like VS Code Settings, Linear Settings, Arc preferences.
2. **Instant save** — Every change persists immediately. No "Save" button. The `save()` call fires on blur/change with a 300ms debounce.
3. **Search-first** — A persistent search bar at the top filters all sections and highlights matching fields.
4. **Progressive disclosure** — Simple controls visible by default, advanced options behind expandable sections.
5. **Consistent component language** — Every input, toggle, select, slider follows the same visual grammar.

### Layout Reference

```
┌─────────────────────────────────────────────────────────────────┐
│  Settings                                        [⌘K Search]   │
├──────────────┬──────────────────────────────────────────────────┤
│              │                                                  │
│  🔑 Provider │  Provider — OpenRouter                           │
│  🎤 Voice    │  ─────────────────────────────────────────────── │
│  📁 Workspaces│                                                  │
│  🎨 Appearance│  API Key     ┌─────────────────────────────┐    │
│  🔒 Permissions│             │ sk-or-••••••••••••••••••     │ 👁 │
│  🔌 MCP      │             └─────────────────────────────┘    │
│  📱 Telegram  │                                                  │
│  ℹ️ About     │  Base URL    ┌─────────────────────────────┐    │
│              │             │ https://openrouter.ai/api/v1 │    │
│              │             └─────────────────────────────┘    │
│              │                                                  │
│              │  Model        ┌─────────────────────────────┐    │
│              │             │ Claude Sonnet 4        ▼     │    │
│              │             └─────────────────────────────┘    │
│              │                                                  │
│              │  ┌─────────────────────────────────────────┐    │
│              │  │ Max Tokens        [──●────────] 4096    │    │
│              │  └─────────────────────────────────────────┘    │
│              │                                                  │
│              │  ┌─────────────────────────────────────────┐    │
│              │  │ Temperature       [──────●────] 0.7     │    │
│              │  └─────────────────────────────────────────┘    │
│              │                                                  │
│              │  ── Advanced ──                                  │
│              │                                                  │
│              │  Sub-agent model  Claude Haiku 4.5        ▼     │
│              │  Optimizer model  Claude Haiku 4.5        ▼     │
│              │                                                  │
└──────────────┴──────────────────────────────────────────────────┘
```

### Color System

Reuse the existing spatial palette from `dashboard.css:1-64`. Add new tokens:

```css
/* Settings-specific tokens */
--settings-sidebar-width: 220px;
--settings-sidebar-bg: var(--sidebar-bg);
--settings-sidebar-active: var(--sidebar-active);
--settings-sidebar-hover: var(--sidebar-hover);
--settings-section-gap: 24px;
--settings-field-gap: 16px;
--settings-label-color: var(--text-dim);
--settings-hint-color: var(--text-faint);
--settings-danger: #ef4444;
--settings-danger-soft: rgba(239, 68, 68, 0.12);
--settings-success: #22c55e;
--settings-success-soft: rgba(34, 197, 94, 0.12);
--settings-warning: #f59e0b;
--settings-warning-soft: rgba(245, 158, 11, 0.12);
```

---

## 3. Settings Architecture

### Tab Registry

```typescript
// src/renderer/main/settings/types.ts

import type { LucideIcon } from 'lucide-react'
import {
  Key, Mic, FolderOpen, Palette, Shield, Plug,
  Smartphone, Info
} from 'lucide-react'

export interface SettingsTab {
  id: string
  label: string
  icon: LucideIcon
  badge?: number            // e.g. connected MCP count
  danger?: boolean          // red icon for destructive sections
  component: React.LazyExoticComponent<React.FC>
}

export const SETTINGS_TABS: SettingsTab[] = [
  { id: 'provider',     label: 'Provider',      icon: Key,       component: lazy(() => import('./ProviderSettings')) },
  { id: 'voice',        label: 'Voice',          icon: Mic,       component: lazy(() => import('./VoiceSettings')) },
  { id: 'workspaces',   label: 'Workspaces',     icon: FolderOpen, component: lazy(() => import('./WorkspaceSettings')) },
  { id: 'appearance',   label: 'Appearance',     icon: Palette,   component: lazy(() => import('./AppearanceSettings')) },
  { id: 'permissions',  label: 'Permissions',    icon: Shield,    component: lazy(() => import('./PermissionsSettings')) },
  { id: 'mcp',          label: 'MCP Servers',    icon: Plug,      component: lazy(() => import('./McpSettingsPanel')), badge: connectedCount },
  { id: 'telegram',     label: 'Telegram',       icon: Smartphone, component: lazy(() => import('./TelegramSettings')) },
  { id: 'about',        label: 'About',          icon: Info,      component: lazy(() => import('./AboutSettings')) },
]
```

### Top-Level Component

```tsx
// src/renderer/main/settings/SettingsShell.tsx

import { useState, useEffect, useMemo, Suspense, useCallback } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Search, X } from 'lucide-react'
import { SETTINGS_TABS } from './types'
import { SettingsSearch } from './SettingsSearch'
import { SettingsBreadcrumb } from './SettingsBreadcrumb'
import './settings.css'

export function SettingsShell() {
  const [activeTab, setActiveTab] = useState('provider')
  const [searchQuery, setSearchQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)

  // Keyboard shortcut: Cmd/Ctrl + K to open search
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault()
        setSearchOpen(true)
      }
      if (e.key === 'Escape') setSearchOpen(false)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  // Sync tab with hash for deep linking
  useEffect(() => {
    const hash = window.location.hash.replace('#', '')
    if (SETTINGS_TABS.some(t => t.id === hash)) setActiveTab(hash)
  }, [])

  useEffect(() => {
    window.location.hash = activeTab
  }, [activeTab])

  const ActiveComponent = useMemo(
    () => SETTINGS_TABS.find(t => t.id === activeTab)?.component,
    [activeTab]
  )

  return (
    <div className="settings-shell">
      {/* Sidebar */}
      <nav className="settings-sidebar" role="tablist" aria-label="Settings navigation">
        <div className="settings-sidebar-header">
          <h1 className="settings-sidebar-title">Settings</h1>
        </div>

        <button
          className="settings-search-trigger"
          onClick={() => setSearchOpen(true)}
          aria-label="Search settings (Ctrl+K)"
        >
          <Search size={14} />
          <span>Search settings…</span>
          <kbd>⌘K</kbd>
        </button>

        <div className="settings-sidebar-tabs">
          {SETTINGS_TABS.map((tab) => (
            <button
              key={tab.id}
              className={`settings-tab ${activeTab === tab.id ? 'active' : ''}`}
              role="tab"
              aria-selected={activeTab === tab.id}
              onClick={() => setActiveTab(tab.id)}
            >
              <tab.icon size={15} className="settings-tab-icon" />
              <span className="settings-tab-label">{tab.label}</span>
              {tab.badge != null && tab.badge > 0 && (
                <span className="settings-tab-badge">{tab.badge}</span>
              )}
            </button>
          ))}
        </div>
      </nav>

      {/* Content */}
      <main className="settings-content" role="tabpanel">
        <AnimatePresence mode="wait">
          <motion.div
            key={activeTab}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
            className="settings-content-inner"
          >
            <Suspense fallback={<SettingsSkeleton />}>
              {ActiveComponent && <ActiveComponent />}
            </Suspense>
          </motion.div>
        </AnimatePresence>
      </main>

      {/* Search overlay */}
      <AnimatePresence>
        {searchOpen && (
          <SettingsSearch
            query={searchQuery}
            onQueryChange={setSearchQuery}
            onClose={() => { setSearchOpen(false); setSearchQuery('') }}
            onNavigate={(tabId) => { setActiveTab(tabId); setSearchOpen(false) }}
          />
        )}
      </AnimatePresence>
    </div>
  )
}
```

### CSS Layout

```css
/* src/renderer/main/settings/settings.css */

/* ── Shell ─────────────────────────────────────────────────────────────── */
.settings-shell {
  display: flex;
  height: 100%;
  background: var(--void);
}

/* ── Sidebar ───────────────────────────────────────────────────────────── */
.settings-sidebar {
  width: var(--settings-sidebar-width);
  min-width: var(--settings-sidebar-width);
  background: var(--sidebar-bg);
  border-right: 1px solid var(--sidebar-hair);
  display: flex;
  flex-direction: column;
  padding: 16px 0;
  overflow-y: auto;
}

.settings-sidebar-header {
  padding: 0 16px 12px;
}

.settings-sidebar-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
  margin: 0;
  letter-spacing: -0.2px;
}

/* ── Search trigger ────────────────────────────────────────────────────── */
.settings-search-trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 12px 16px;
  padding: 8px 10px;
  background: var(--card);
  border: 1px solid var(--hair);
  border-radius: var(--rsm);
  color: var(--text-dim);
  font-size: 12px;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.settings-search-trigger:hover {
  background: var(--card-hi);
  border-color: rgba(95, 191, 199, 0.15);
}
.settings-search-trigger kbd {
  margin-left: auto;
  font-size: 10px;
  padding: 2px 5px;
  background: var(--hover);
  border: 1px solid var(--hair);
  border-radius: 4px;
  color: var(--text-faint);
  font-family: inherit;
}

/* ── Tab buttons ───────────────────────────────────────────────────────── */
.settings-sidebar-tabs {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 0 8px;
}

.settings-tab {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border: none;
  border-radius: var(--rsm);
  background: transparent;
  color: var(--sidebar-text);
  font-size: 13px;
  font-weight: 450;
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
  text-align: left;
}
.settings-tab:hover {
  background: var(--sidebar-hover);
  color: var(--text);
}
.settings-tab.active {
  background: var(--settings-sidebar-active);
  color: var(--text);
}
.settings-tab-icon {
  flex: none;
  opacity: 0.7;
}
.settings-tab.active .settings-tab-icon {
  opacity: 1;
  color: var(--accent);
}
.settings-tab-badge {
  margin-left: auto;
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  background: var(--accent-soft);
  color: var(--accent);
  border-radius: 999px;
}

/* ── Content area ──────────────────────────────────────────────────────── */
.settings-content {
  flex: 1;
  overflow-y: auto;
  padding: 24px 32px 48px;
}

.settings-content-inner {
  max-width: 640px;
}

/* ── Section headers ───────────────────────────────────────────────────── */
.settings-section-title {
  font-size: 18px;
  font-weight: 600;
  color: var(--text);
  margin: 0 0 4px;
  letter-spacing: -0.3px;
}
.settings-section-desc {
  font-size: 13px;
  color: var(--text-dim);
  line-height: 1.5;
  margin: 0 0 20px;
  max-width: 48ch;
}

/* ── Field groups ──────────────────────────────────────────────────────── */
.settings-field-group {
  display: flex;
  flex-direction: column;
  gap: var(--settings-field-gap);
  margin-bottom: 24px;
}

.settings-field-group-header {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.8px;
  color: var(--text-faint);
  margin-bottom: 4px;
}

/* ── Divider ───────────────────────────────────────────────────────────── */
.settings-divider {
  border: none;
  border-top: 1px solid var(--hair);
  margin: 24px 0;
}

/* ── Collapse / advanced section ───────────────────────────────────────── */
.settings-advanced-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 0;
  background: none;
  border: none;
  color: var(--text-dim);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: color 0.15s;
}
.settings-advanced-toggle:hover {
  color: var(--text);
}
.settings-advanced-toggle svg {
  transition: transform 0.2s;
}
.settings-advanced-toggle.open svg {
  transform: rotate(90deg);
}

/* ── Skeleton loader ───────────────────────────────────────────────────── */
.settings-skeleton {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 24px 0;
}
.settings-skel-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.settings-skel-label {
  width: 80px;
  height: 10px;
  border-radius: 5px;
  background: linear-gradient(90deg, var(--card-hi) 25%, var(--hair) 37%, var(--card-hi) 63%);
  background-size: 400% 100%;
  animation: settings-shimmer 1.3s ease-in-out infinite;
}
.settings-skel-input {
  width: 100%;
  height: 38px;
  border-radius: var(--rsm);
  background: linear-gradient(90deg, var(--card-hi) 25%, var(--hair) 37%, var(--card-hi) 63%);
  background-size: 400% 100%;
  animation: settings-shimmer 1.3s ease-in-out infinite;
}
@keyframes settings-shimmer {
  0% { background-position: 100% 0; }
  100% { background-position: 0 0; }
}
```

---

## 4. Form Components

### Field Wrapper

Every setting uses a consistent field wrapper component:

```tsx
// src/renderer/main/settings/components/SettingsField.tsx

import type { ReactNode } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { AlertCircle, Check } from 'lucide-react'

interface SettingsFieldProps {
  label: string
  hint?: string
  error?: string
  success?: string
  required?: boolean
  children: ReactNode
  layout?: 'stacked' | 'inline' | 'row'
}

export function SettingsField({
  label, hint, error, success, required, children, layout = 'stacked'
}: SettingsFieldProps) {
  return (
    <div className={`settings-field settings-field--${layout}`}>
      <label className="settings-field-label">
        {label}
        {required && <span className="settings-field-required">*</span>}
      </label>
      {hint && <p className="settings-field-hint">{hint}</p>}
      <div className="settings-field-control">
        {children}
      </div>
      <AnimatePresence>
        {error && (
          <motion.div
            className="settings-field-error"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
          >
            <AlertCircle size={12} />
            <span>{error}</span>
          </motion.div>
        )}
        {success && (
          <motion.div
            className="settings-field-success"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
          >
            <Check size={12} />
            <span>{success}</span>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
```

```css
/* Field styles */
.settings-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.settings-field--inline {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.settings-field-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
}
.settings-field-required {
  color: var(--settings-danger);
  margin-left: 2px;
}
.settings-field-hint {
  font-size: 12px;
  color: var(--settings-hint-color);
  line-height: 1.45;
  margin: 0;
  max-width: 52ch;
}
.settings-field-error {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--settings-danger);
  overflow: hidden;
}
.settings-field-success {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--settings-success);
  overflow: hidden;
}
```

### Input Component

```tsx
// src/renderer/main/settings/components/SettingsInput.tsx

import { useState, useRef, useCallback } from 'react'
import { Eye, EyeOff } from 'lucide-react'

interface SettingsInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange'> {
  value: string | number
  onChange: (value: string | number) => void
  debounce?: number
  validate?: (value: string) => string | null
  prefix?: string
  suffix?: string
}

export function SettingsInput({
  value: initialValue,
  onChange,
  debounce = 300,
  validate,
  prefix,
  suffix,
  type,
  ...props
}: SettingsInputProps) {
  const [localValue, setLocalValue] = useState(initialValue)
  const [error, setError] = useState<string | null>(null)
  const [focused, setFocused] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout>>()
  const isPassword = type === 'password'
  const [showPassword, setShowPassword] = useState(false)

  const commit = useCallback((val: string | number) => {
    if (validate) {
      const err = validate(String(val))
      if (err) { setError(err); return }
    }
    setError(null)
    onChange(val)
  }, [validate, onChange])

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value
    setLocalValue(val)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      commit(props.type === 'number' ? Number(val) : val)
    }, debounce)
  }

  const handleBlur = () => {
    setFocused(false)
    if (timerRef.current) clearTimeout(timerRef.current)
    commit(localValue)
  }

  return (
    <div className={`settings-input-wrap ${focused ? 'focused' : ''} ${error ? 'error' : ''}`}>
      {prefix && <span className="settings-input-prefix">{prefix}</span>}
      <input
        {...props}
        type={isPassword ? (showPassword ? 'text' : 'password') : type}
        value={localValue}
        onChange={handleChange}
        onFocus={() => setFocused(true)}
        onBlur={handleBlur}
        className="settings-input"
      />
      {suffix && <span className="settings-input-suffix">{suffix}</span>}
      {isPassword && (
        <button
          type="button"
          className="settings-input-eye"
          onClick={() => setShowPassword(!showPassword)}
          tabIndex={-1}
        >
          {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
      )}
    </div>
  )
}
```

```css
.settings-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
  background: rgba(4, 11, 15, 0.5);
  border: 1px solid var(--card-border);
  border-radius: var(--rsm);
  transition: border-color 0.15s, box-shadow 0.15s;
}
.settings-input-wrap.focused {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.settings-input-wrap.error {
  border-color: var(--settings-danger);
  box-shadow: 0 0 0 3px var(--settings-danger-soft);
}
.settings-input {
  flex: 1;
  background: transparent;
  border: none;
  outline: none;
  color: var(--text);
  font: inherit;
  padding: 9px 12px;
  min-width: 0;
}
.settings-input::placeholder {
  color: var(--text-faint);
}
.settings-input-prefix,
.settings-input-suffix {
  font-size: 12px;
  color: var(--text-dim);
  padding: 0 10px;
  flex: none;
  user-select: none;
}
.settings-input-eye {
  position: absolute;
  right: 8px;
  top: 50%;
  transform: translateY(-50%);
  background: none;
  border: none;
  padding: 4px;
  color: var(--text-dim);
  cursor: pointer;
  display: flex;
  align-items: center;
}
.settings-input-eye:hover {
  color: var(--text);
}
```

### Toggle Component

```tsx
// src/renderer/main/settings/components/SettingsToggle.tsx

interface SettingsToggleProps {
  checked: boolean
  onChange: (checked: boolean) => void
  label?: string
  hint?: string
  disabled?: boolean
}

export function SettingsToggle({
  checked, onChange, label, hint, disabled
}: SettingsToggleProps) {
  return (
    <div className="settings-toggle-row">
      <div className="settings-toggle-text">
        {label && <span className="settings-toggle-label">{label}</span>}
        {hint && <span className="settings-toggle-hint">{hint}</span>}
      </div>
      <button
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        className={`settings-toggle ${checked ? 'on' : 'off'}`}
        onClick={() => onChange(!checked)}
      >
        <span className="settings-toggle-thumb" />
      </button>
    </div>
  )
}
```

```css
.settings-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 0;
}
.settings-toggle-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.settings-toggle-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
}
.settings-toggle-hint {
  font-size: 12px;
  color: var(--settings-hint-color);
}
.settings-toggle {
  position: relative;
  width: 40px;
  height: 22px;
  border-radius: 11px;
  border: none;
  padding: 0;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 0.2s;
}
.settings-toggle.off {
  background: var(--slate);
}
.settings-toggle.on {
  background: var(--accent);
}
.settings-toggle:disabled {
  opacity: 0.5;
  cursor: default;
}
.settings-toggle-thumb {
  position: absolute;
  top: 3px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
  transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);
}
.settings-toggle.off .settings-toggle-thumb {
  transform: translateX(3px);
}
.settings-toggle.on .settings-toggle-thumb {
  transform: translateX(21px);
}
```

### Slider Component

```tsx
// src/renderer/main/settings/components/SettingsSlider.tsx

import { useState, useRef, useCallback } from 'react'

interface SettingsSliderProps {
  value: number
  onChange: (value: number) => void
  min: number
  max: number
  step?: number
  format?: (value: number) => string
  label?: string
}

export function SettingsSlider({
  value: initialValue,
  onChange,
  min,
  max,
  step = 1,
  format = (v) => String(v),
  label
}: SettingsSliderProps) {
  const [localValue, setLocalValue] = useState(initialValue)
  const trackRef = useRef<HTMLDivElement>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout>>()

  const pct = ((localValue - min) / (max - min)) * 100

  const commit = useCallback((val: number) => {
    onChange(Math.round(val / step) * step)
  }, [onChange, step])

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Number(e.target.value)
    setLocalValue(val)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => commit(val), 100)
  }

  return (
    <div className="settings-slider">
      <div className="settings-slider-header">
        {label && <span className="settings-slider-label">{label}</span>}
        <span className="settings-slider-value">{format(localValue)}</span>
      </div>
      <div className="settings-slider-track" ref={trackRef}>
        <div
          className="settings-slider-fill"
          style={{ width: `${pct}%` }}
        />
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={localValue}
          onChange={handleChange}
          className="settings-slider-input"
        />
      </div>
      <div className="settings-slider-ticks">
        <span>{format(min)}</span>
        <span>{format(max)}</span>
      </div>
    </div>
  )
}
```

```css
.settings-slider {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 0;
}
.settings-slider-header {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
}
.settings-slider-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
}
.settings-slider-value {
  font-size: 13px;
  font-weight: 600;
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}
.settings-slider-track {
  position: relative;
  height: 6px;
  background: var(--slate);
  border-radius: 3px;
}
.settings-slider-fill {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  background: var(--accent);
  border-radius: 3px;
  transition: width 0.05s;
}
.settings-slider-input {
  position: absolute;
  top: 50%;
  left: 0;
  width: 100%;
  height: 20px;
  transform: translateY(-50%);
  -webkit-appearance: none;
  appearance: none;
  background: transparent;
  cursor: pointer;
  margin: 0;
}
.settings-slider-input::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--accent);
  border: 2px solid var(--void);
  box-shadow: 0 0 0 1px var(--accent), 0 2px 6px rgba(0, 0, 0, 0.3);
  cursor: grab;
}
.settings-slider-input::-webkit-slider-thumb:active {
  cursor: grabbing;
  transform: scale(1.15);
}
.settings-slider-ticks {
  display: flex;
  justify-content: space-between;
  font-size: 10px;
  color: var(--text-faint);
}
```

### Select Component (Dropdown)

```tsx
// src/renderer/main/settings/components/SettingsSelect.tsx

import { useState, useRef, useEffect } from 'react'
import { ChevronDown, Check } from 'lucide-react'
import { AnimatePresence, motion } from 'framer-motion'

interface SelectOption {
  value: string
  label: string
  description?: string
  icon?: React.ReactNode
  disabled?: boolean
}

interface SettingsSelectProps {
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  placeholder?: string
  renderOption?: (option: SelectOption) => React.ReactNode
}

export function SettingsSelect({
  value, options, onChange, placeholder = 'Select…', renderOption
}: SettingsSelectProps) {
  const [open, setOpen] = useState(false)
  const [highlightedIndex, setHighlightedIndex] = useState(-1)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const selected = options.find(o => o.value === value)

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (!triggerRef.current?.contains(e.target as Node) &&
          !listRef.current?.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        setHighlightedIndex(i => Math.min(i + 1, options.length - 1))
        break
      case 'ArrowUp':
        e.preventDefault()
        setHighlightedIndex(i => Math.max(i - 1, 0))
        break
      case 'Enter':
      case ' ':
        e.preventDefault()
        if (highlightedIndex >= 0) {
          onChange(options[highlightedIndex].value)
          setOpen(false)
        }
        break
      case 'Escape':
        setOpen(false)
        break
    }
  }

  return (
    <div className="settings-select-wrap">
      <button
        ref={triggerRef}
        className={`settings-select-trigger ${open ? 'open' : ''}`}
        onClick={() => setOpen(!open)}
        onKeyDown={handleKeyDown}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="settings-select-value">
          {selected ? (renderOption ? renderOption(selected) : selected.label) : placeholder}
        </span>
        <ChevronDown size={14} className="settings-select-chevron" />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            ref={listRef}
            className="settings-select-dropdown"
            role="listbox"
            initial={{ opacity: 0, y: -4, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.98 }}
            transition={{ duration: 0.12 }}
          >
            {options.map((option, i) => (
              <div
                key={option.value}
                className={`settings-select-option ${
                  option.value === value ? 'selected' : ''
                } ${i === highlightedIndex ? 'highlighted' : ''} ${
                  option.disabled ? 'disabled' : ''
                }`}
                role="option"
                aria-selected={option.value === value}
                onClick={() => {
                  if (!option.disabled) {
                    onChange(option.value)
                    setOpen(false)
                  }
                }}
              >
                {option.icon && <span className="settings-select-option-icon">{option.icon}</span>}
                <div className="settings-select-option-text">
                  <span className="settings-select-option-label">{option.label}</span>
                  {option.description && (
                    <span className="settings-select-option-desc">{option.description}</span>
                  )}
                </div>
                {option.value === value && <Check size={14} className="settings-select-check" />}
              </div>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
```

```css
.settings-select-wrap {
  position: relative;
}
.settings-select-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 9px 12px;
  background: rgba(4, 11, 15, 0.5);
  border: 1px solid var(--card-border);
  border-radius: var(--rsm);
  color: var(--text);
  font: inherit;
  cursor: pointer;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.settings-select-trigger:hover {
  border-color: rgba(95, 191, 199, 0.2);
}
.settings-select-trigger.open {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.settings-select-value {
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
.settings-select-chevron {
  flex: none;
  color: var(--text-dim);
  transition: transform 0.2s;
}
.settings-select-trigger.open .settings-select-chevron {
  transform: rotate(180deg);
}
.settings-select-dropdown {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  max-height: 240px;
  overflow-y: auto;
  background: var(--panel-solid);
  border: 1px solid var(--card-border);
  border-radius: var(--rsm);
  box-shadow: var(--float-shadow);
  z-index: 100;
  padding: 4px;
}
.settings-select-option {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.1s;
}
.settings-select-option:hover,
.settings-select-option.highlighted {
  background: var(--hover);
}
.settings-select-option.selected {
  background: var(--settings-sidebar-active);
}
.settings-select-option.disabled {
  opacity: 0.4;
  cursor: default;
}
.settings-select-option-icon {
  flex: none;
  color: var(--text-dim);
}
.settings-select-option-text {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.settings-select-option-label {
  font-size: 13px;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.settings-select-option-desc {
  font-size: 11px;
  color: var(--text-faint);
}
.settings-select-check {
  flex: none;
  color: var(--accent);
}
```

---

## 5. Model Picker

A rich dropdown that shows model cards with pricing, capabilities, and provider info.

### Data Model

```typescript
// src/renderer/main/settings/model-catalog.ts

export interface ModelInfo {
  id: string                // e.g. "anthropic/claude-sonnet-4"
  name: string              // e.g. "Claude Sonnet 4"
  provider: string          // e.g. "Anthropic"
  tier: 'flagship' | 'fast' | 'reasoning' | 'embedding'
  contextWindow: number     // e.g. 200000
  inputPricePer1M: number   // e.g. 3.00
  outputPricePer1M: number  // e.g. 15.00
  capabilities: ModelCapability[]
  description: string
  recommended?: boolean
}

export type ModelCapability =
  | 'vision' | 'tools' | 'json-mode' | 'streaming'
  | 'code' | 'reasoning' | 'multilingual'

// Curated catalog — this is the source of truth for the picker UI.
// The user can still type any model ID in the raw input field.
export const MODEL_CATALOG: ModelInfo[] = [
  {
    id: 'anthropic/claude-sonnet-4',
    name: 'Claude Sonnet 4',
    provider: 'Anthropic',
    tier: 'flagship',
    contextWindow: 200_000,
    inputPricePer1M: 3.00,
    outputPricePer1M: 15.00,
    capabilities: ['vision', 'tools', 'json-mode', 'streaming', 'code', 'reasoning'],
    description: 'Best balance of intelligence and speed. Recommended for most tasks.',
    recommended: true,
  },
  {
    id: 'anthropic/claude-haiku-4.5',
    name: 'Claude Haiku 4.5',
    provider: 'Anthropic',
    tier: 'fast',
    contextWindow: 200_000,
    inputPricePer1M: 0.80,
    outputPricePer1M: 4.00,
    capabilities: ['vision', 'tools', 'json-mode', 'streaming', 'code'],
    description: 'Fast and affordable. Ideal for sub-agents and quick tasks.',
    recommended: true,
  },
  // ... more models
]
```

### Model Picker Component

```tsx
// src/renderer/main/settings/components/ModelPicker.tsx

import { useState, useMemo } from 'react'
import { Search, Zap, Brain, Sparkles, ArrowRight } from 'lucide-react'
import { SettingsSelect } from './SettingsSelect'
import { MODEL_CATALOG, type ModelInfo, type ModelCapability } from '../model-catalog'

const TIER_ICONS: Record<ModelInfo['tier'], React.ReactNode> = {
  flagship: <Sparkles size={13} />,
  fast: <Zap size={13} />,
  reasoning: <Brain size={13} />,
  embedding: <ArrowRight size={13} />,
}

const CAPABILITY_LABELS: Record<ModelCapability, string> = {
  vision: 'Vision',
  tools: 'Tools',
  'json-mode': 'JSON',
  streaming: 'Stream',
  code: 'Code',
  reasoning: 'Reason',
  multilingual: 'i18n',
}

interface ModelPickerProps {
  value: string
  onChange: (modelId: string) => void
  role?: 'orchestrator' | 'subagent' | 'optimizer'
}

export function ModelPicker({ value, onChange, role = 'orchestrator' }: ModelPickerProps) {
  const [search, setSearch] = useState('')
  const [customMode, setCustomMode] = useState(false)

  const isInCatalog = MODEL_CATALOG.some(m => m.id === value)

  const filtered = useMemo(() => {
    const q = search.toLowerCase()
    return MODEL_CATALOG.filter(m =>
      m.name.toLowerCase().includes(q) ||
      m.provider.toLowerCase().includes(q) ||
      m.id.toLowerCase().includes(q)
    )
  }, [search])

  if (customMode) {
    return (
      <div className="model-picker-custom">
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="org/model-name"
          className="settings-input"
          autoFocus
        />
        <button
          className="model-picker-custom-exit"
          onClick={() => setCustomMode(false)}
        >
          Back to picker
        </button>
      </div>
    )
  }

  return (
    <div className="model-picker">
      <SettingsSelect
        value={value}
        onChange={onChange}
        placeholder="Select a model…"
        options={filtered.map(m => ({
          value: m.id,
          label: m.name,
          description: m.provider,
          icon: TIER_ICONS[m.tier],
        }))}
        renderOption={(opt) => {
          const model = MODEL_CATALOG.find(m => m.id === opt.value)
          if (!model) return <span>{opt.label}</span>
          return (
            <div className="model-picker-option">
              <div className="model-picker-option-top">
                <span className="model-picker-option-name">{model.name}</span>
                <span className={`model-picker-tier ${model.tier}`}>{model.tier}</span>
                {model.recommended && <span className="model-picker-rec">Rec</span>}
              </div>
              <div className="model-picker-option-meta">
                <span>{(model.contextWindow / 1000).toFixed(0)}k ctx</span>
                <span>${model.inputPricePer1M.toFixed(2)} / ${model.outputPricePer1M.toFixed(2)} per 1M</span>
              </div>
              <div className="model-picker-caps">
                {model.capabilities.map(c => (
                  <span key={c} className="model-picker-cap">{CAPABILITY_LABELS[c]}</span>
                ))}
              </div>
            </div>
          )
        }}
      />
      {!isInCatalog && value && (
        <div className="model-picker-unknown">
          <span>Custom model: </span>
          <code>{value}</code>
          <button onClick={() => setCustomMode(true)}>Edit</button>
        </div>
      )}
      <button
        className="settings-advanced-toggle"
        onClick={() => setCustomMode(true)}
      >
        Enter model ID manually
      </button>
    </div>
  )
}
```

```css
.model-picker-option {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 2px 0;
}
.model-picker-option-top {
  display: flex;
  align-items: center;
  gap: 6px;
}
.model-picker-option-name {
  font-size: 13px;
  font-weight: 500;
}
.model-picker-tier {
  font-size: 9px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--hover);
  color: var(--text-dim);
}
.model-picker-tier.flagship { background: var(--accent-soft); color: var(--accent); }
.model-picker-tier.fast { background: var(--settings-success-soft); color: var(--settings-success); }
.model-picker-tier.reasoning { background: var(--settings-warning-soft); color: var(--settings-warning); }
.model-picker-rec {
  font-size: 9px;
  font-weight: 700;
  text-transform: uppercase;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent);
}
.model-picker-option-meta {
  display: flex;
  gap: 12px;
  font-size: 11px;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}
.model-picker-caps {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
  margin-top: 2px;
}
.model-picker-cap {
  font-size: 9px;
  font-weight: 600;
  padding: 1px 5px;
  border-radius: 3px;
  background: var(--card-hi);
  border: 1px solid var(--hair);
  color: var(--text-dim);
  text-transform: uppercase;
  letter-spacing: 0.3px;
}
.model-picker-custom {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.model-picker-custom-exit {
  font-size: 12px;
  color: var(--text-dim);
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
}
.model-picker-custom-exit:hover {
  color: var(--text);
}
.model-picker-unknown {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-dim);
  margin-top: 4px;
}
.model-picker-unknown code {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 11px;
  color: var(--accent);
  background: var(--card-hi);
  padding: 2px 6px;
  border-radius: 4px;
}
.model-picker-unknown button {
  font-size: 11px;
  color: var(--accent);
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  text-decoration: underline;
}
```

---

## 6. Voice Settings

### Design

```
┌──────────────────────────────────────────────────────┐
│  Voice                                               │
│  ─────────────────────────────────────────────────── │
│  Codexa uses local, private voice processing.        │
│  Speech recognition (Whisper) and TTS (Kokoro) run   │
│  entirely on your machine.                           │
│                                                      │
│  Voice replies          [━━━━━━━━━━━━━●] Enabled     │
│  Wake word              [━━━━━━━━━━━━━●] Enabled     │
│  Agent mode             [Auto — run tasks ▼]         │
│                                                      │
│  ── Voice Profile ─────────────────────────────────  │
│                                                      │
│  Profile                   [Heart — US female    ▼]  │
│                                                      │
│  ┌─ Preview ──────────────────────────────────────┐  │
│  │  🔊 Play sample                                │  │
│  │  "Hello, I'm Codexa. How can I help you today?"│  │
│  │  ┌──────────────────────────────────────────┐  │  │
│  │  │ ▁▂▃▅▆▇▆▅▃▂▁▂▃▅▆▇▆▅▃▂▁▂▃▅▆▇▆▅▃       │  │  │
│  │  └──────────────────────────────────────────┘  │  │
│  │  Speed  [━━━━━━━●━━━━━━] 1.1x                  │  │
│  └──────────────────────────────────────────────┘  │
│                                                      │
│  ── Wake Word ─────────────────────────────────────  │
│                                                      │
│  Listen for "Hey Codexa"                             │
│  Sensitivity  [━━━━━━━●━━━━━━] 70%                   │
│                                                      │
│  ── Advanced ──                                      │
│  STT model      [base.en                       ▼]   │
│  Mic device     [Default (pulse)               ▼]   │
└──────────────────────────────────────────────────────┘
```

### Component

```tsx
// src/renderer/main/settings/VoiceSettings.tsx

import { useState, useRef, useEffect } from 'react'
import { Volume2, Loader2 } from 'lucide-react'
import { SettingsField } from './components/SettingsField'
import { SettingsToggle } from './components/SettingsToggle'
import { SettingsSelect } from './components/SettingsSelect'
import { SettingsSlider } from './components/SettingsSlider'
import { SettingsInput } from './components/SettingsInput'
import { SettingsSection } from './components/SettingsSection'
import { KOKORO_VOICES } from '@shared/voice'

export default function VoiceSettings() {
  const [settings, setSettings] = useSettings()
  const [previewing, setPreviewing] = useState(false)
  const [waveform, setWaveform] = useState<number[]>([])
  const audioCtxRef = useRef<AudioContext>()
  const analyserRef = useRef<AnalyserNode>()
  const animFrameRef = useRef<number>()

  // Waveform visualization
  useEffect(() => {
    return () => {
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current)
    }
  }, [])

  async function playPreview(voiceId: string) {
    if (previewing) return
    setPreviewing(true)
    try {
      // Use Web Audio API for waveform visualization
      const ctx = new AudioContext()
      audioCtxRef.current = ctx
      const analyser = ctx.createAnalyser()
      analyserRef.current = analyser
      analyser.fftSize = 128

      // Trigger TTS via IPC and play returned audio
      const audioBuffer = await window.codexa.previewVoice(voiceId, "Hello, I'm Codexa. How can I help you today?")
      const source = ctx.createBufferSource()
      source.buffer = audioBuffer
      source.connect(analyser)
      analyser.connect(ctx.destination)
      source.start()

      // Animate waveform
      const dataArray = new Uint8Array(analyser.frequencyBinCount)
      const animate = () => {
        analyser.getByteFrequencyData(dataArray)
        setWaveform([...dataArray])
        animFrameRef.current = requestAnimationFrame(animate)
      }
      animate()

      source.onended = () => {
        setPreviewing(false)
        if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current)
        ctx.close()
      }
    } catch {
      setPreviewing(false)
    }
  }

  return (
    <div>
      <h2 className="settings-section-title">Voice</h2>
      <p className="settings-section-desc">
        Local, private voice — speech recognition (Whisper) and the spoken reply
        (Kokoro) both run on your machine.
      </p>

      <SettingsSection title="Controls">
        <SettingsToggle
          label="Voice replies"
          hint="Speak responses instead of displaying text"
          checked={settings?.voice.enabled ?? false}
          onChange={(v) => patchVoice('enabled', v)}
        />
        <SettingsToggle
          label="Wake word"
          hint={`
            Listen for "Hey Codexa" to activate voice mode
          `}
          checked={settings?.voice.wakeWord ?? true}
          onChange={(v) => patchVoice('wakeWord', v)}
        />
        <SettingsField label="Agent mode">
          <SettingsSelect
            value={settings?.voice.agentMode ?? 'auto'}
            onChange={(v) => patchVoice('agentMode', v as 'auto' | 'plan')}
            options={[
              { value: 'auto', label: 'Auto', description: 'Run tasks hands-free with auto-approved tool calls' },
              { value: 'plan', label: 'Plan', description: 'Describe steps first, execute only on confirmation' },
            ]}
          />
        </SettingsField>
      </SettingsSection>

      <hr className="settings-divider" />

      <SettingsSection title="Voice Profile">
        <SettingsField
          label="Profile"
          hint={`${KOKORO_VOICES.length} voices available`}
        >
          <SettingsSelect
            value={settings?.voice.ttsVoice ?? 'af_heart'}
            onChange={(v) => patchVoice('ttsVoice', v)}
            options={KOKORO_VOICES.map(v => ({
              value: v.id,
              label: v.label,
            }))}
          />
        </SettingsField>

        {/* Live preview */}
        <div className="voice-preview">
          <button
            className={`voice-preview-btn ${previewing ? 'active' : ''}`}
            onClick={() => playPreview(settings?.voice.ttsVoice ?? 'af_heart')}
            disabled={previewing}
          >
            {previewing ? <Loader2 size={14} className="spin" /> : <Volume2 size={14} />}
            {previewing ? 'Playing…' : 'Play sample'}
          </button>

          {/* Waveform */}
          <div className="voice-waveform">
            {waveform.length > 0 ? (
              waveform.slice(0, 32).map((val, i) => (
                <div
                  key={i}
                  className="voice-waveform-bar"
                  style={{ height: `${(val / 255) * 40}px` }}
                />
              ))
            ) : (
              <div className="voice-waveform-placeholder">
                {Array.from({ length: 32 }).map((_, i) => (
                  <div key={i} className="voice-waveform-bar idle" style={{ height: '4px' }} />
                ))}
              </div>
            )}
          </div>

          <SettingsSlider
            label="Speed"
            value={1.1}
            onChange={() => {}}
            min={0.5}
            max={2.0}
            step={0.1}
            format={(v) => `${v.toFixed(1)}x`}
          />
        </div>
      </SettingsSection>

      <hr className="settings-divider" />

      <SettingsSection title="Wake Word" advanced>
        <SettingsSlider
          label="Sensitivity"
          value={70}
          onChange={() => {}}
          min={30}
          max={100}
          format={(v) => `${v}%`}
        />
      </SettingsSection>

      <SettingsSection title="Advanced" advanced>
        <SettingsField label="STT model">
          <SettingsSelect
            value={settings?.voice.sttModel ?? 'base.en'}
            onChange={(v) => patchVoice('sttModel', v)}
            options={[
              { value: 'tiny.en', label: 'Tiny (fast, less accurate)' },
              { value: 'base.en', label: 'Base (balanced)', recommended: true },
              { value: 'small.en', label: 'Small (slower, more accurate)' },
              { value: 'medium.en', label: 'Medium (slow, best accuracy)' },
            ]}
          />
        </SettingsField>
        <SettingsField label="Microphone device">
          <SettingsSelect
            value="default"
            onChange={() => {}}
            options={[
              { value: 'default', label: 'Default (system)' },
            ]}
          />
        </SettingsField>
      </SettingsSection>
    </div>
  )
}
```

```css
.voice-preview {
  background: var(--card);
  border: 1px solid var(--card-border);
  border-radius: var(--rcard);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.voice-preview-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  align-self: flex-start;
  padding: 8px 14px;
  background: var(--accent-soft);
  border: 1px solid var(--accent);
  border-radius: var(--rsm);
  color: var(--accent);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s;
}
.voice-preview-btn:hover { background: rgba(61, 220, 151, 0.24); }
.voice-preview-btn:disabled { opacity: 0.6; cursor: default; }
.voice-preview-btn.active { background: var(--accent); color: var(--ink); }

.voice-waveform {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  height: 40px;
  padding: 0 4px;
}
.voice-waveform-bar {
  flex: 1;
  min-width: 3px;
  background: var(--accent);
  border-radius: 2px;
  transition: height 0.05s;
}
.voice-waveform-bar.idle {
  background: var(--hair);
}
.voice-waveform-placeholder {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  width: 100%;
}

.spin { animation: settings-rotate 0.9s linear infinite; }
@keyframes settings-rotate { to { transform: rotate(360deg); } }
```

---

## 7. MCP Marketplace

The marketplace already has excellent patterns. The redesign integrates it into the tabbed layout and unifies it with MCP server management.

### Unified MCP Panel Layout

```
┌──────────────────────────────────────────────────────┐
│  MCP Servers                                         │
│  ─────────────────────────────────────────────────── │
│                                                      │
│  ┌─ Search ────────────────────────────────────────┐ │
│  │ 🔍 Describe what you need…                      │ │
│  └─────────────────────────────────────────────────┘ │
│                                                      │
│  ── Installed (3) ────────────────────────────────── │
│                                                      │
│  🟢 Filesystem      connected · 4 tools   [On] [⋯] │
│  🟡 GitHub          connecting · 0 tools  [On] [⋯] │
│  🔴 Figma           error · 0 tools      [Off][⋯]  │
│                                                      │
│  ── Discover ─────────────────────────────────────── │
│                                                      │
│  ┌─ Card ────────────────────────────────────────┐  │
│  │  Blender MCP            [Verified]            │  │
│  │  Control Blender 3D via natural language.      │  │
│  │  npx -y @anthropic/blender-mcp                │  │
│  │  ████████████████████░░░░ 85% match           │  │
│  │                          [Set up]              │  │
│  └──────────────────────────────────────────────┘  │
│                                                      │
│  ┌─ Card ────────────────────────────────────────┐  │
│  │  Postgres           [From web]                │  │
│  │  Query PostgreSQL databases.                   │  │
│  │  npx -y @modelcontextprotocol/server-postgres │  │
│  │  ██████████████░░░░░░░░░░ 62% match           │  │
│  │                          [Set up]              │  │
│  └──────────────────────────────────────────────┘  │
│                                                      │
│  ── Allowed command prefixes ──────────────────────  │
│  npx  uvx  /usr/bin/env           [+ Add prefix]    │
└──────────────────────────────────────────────────────┘
```

### Changes from Current

1. **Unified** — McpSettings and McpMarketplace merge into one panel with two sections.
2. **Installed section at top** — See what's active first, then discover new ones.
3. **Server row actions** — Each installed server gets a compact action bar: toggle, connect/disconnect, dropdown menu (edit, remove, logs).
4. **Progress** — Existing streaming progress cards remain unchanged (they're already well-designed).
5. **Confirm/Install flows** — Existing `mcpm-confirm` and `mcpm-install` patterns stay as-is.

---

## 8. Search Settings

### Design

A floating search overlay (like Cmd+K / Spotlight) that indexes all setting labels, hints, and values.

```tsx
// src/renderer/main/settings/SettingsSearch.tsx

import { useEffect, useMemo, useRef } from 'react'
import { motion } from 'framer-motion'
import { Search, ArrowRight, Settings } from 'lucide-react'
import { SETTINGS_TABS } from './types'

interface SearchEntry {
  tabId: string
  tabLabel: string
  settingLabel: string
  hint?: string
  keywords: string[]
}

// Static index of all searchable settings
const SEARCH_INDEX: SearchEntry[] = [
  { tabId: 'provider', tabLabel: 'Provider', settingLabel: 'API Key', keywords: ['api', 'key', 'token', 'openrouter', 'auth'] },
  { tabId: 'provider', tabLabel: 'Provider', settingLabel: 'Base URL', keywords: ['url', 'endpoint', 'api', 'openrouter'] },
  { tabId: 'provider', tabLabel: 'Provider', settingLabel: 'Model (orchestrator)', hint: 'Main AI model', keywords: ['model', 'claude', 'gpt', 'llm', 'orchestrator'] },
  { tabId: 'provider', tabLabel: 'Provider', settingLabel: 'Sub-agent model', keywords: ['sub-agent', 'agent', 'model', 'haiku'] },
  { tabId: 'provider', tabLabel: 'Provider', settingLabel: 'Temperature', keywords: ['temp', 'creativity', 'randomness', 'sampling'] },
  { tabId: 'provider', tabLabel: 'Provider', settingLabel: 'Max tokens', keywords: ['token', 'limit', 'context', 'length'] },
  { tabId: 'voice', tabLabel: 'Voice', settingLabel: 'Voice replies', keywords: ['tts', 'speak', 'audio', 'voice'] },
  { tabId: 'voice', tabLabel: 'Voice', settingLabel: 'Wake word', keywords: ['hey codexa', 'activation', 'trigger', 'listen'] },
  { tabId: 'voice', tabLabel: 'Voice', settingLabel: 'Voice profile', keywords: ['kokoro', 'voice', 'speaker', 'accent'] },
  { tabId: 'voice', tabLabel: 'Voice', settingLabel: 'Agent mode', keywords: ['auto', 'plan', 'mode', 'hands-free'] },
  { tabId: 'appearance', tabLabel: 'Appearance', settingLabel: 'Accent color', keywords: ['color', 'theme', 'accent', 'teal'] },
  { tabId: 'appearance', tabLabel: 'Appearance', settingLabel: 'Glass effect', keywords: ['blur', 'glass', 'transparent', 'frosted'] },
  { tabId: 'permissions', tabLabel: 'Permissions', settingLabel: 'Tool approval policy', keywords: ['approve', 'confirm', 'destructive', 'safety'] },
  { tabId: 'mcp', tabLabel: 'MCP Servers', settingLabel: 'MCP servers', keywords: ['mcp', 'tools', 'server', 'plugin', 'extension'] },
  { tabId: 'mcp', tabLabel: 'MCP Servers', settingLabel: 'Marketplace', keywords: ['discover', 'find', 'install', 'search'] },
  { tabId: 'telegram', tabLabel: 'Telegram', settingLabel: 'Bot token', keywords: ['telegram', 'bot', 'token', 'botfather'] },
]

interface SettingsSearchProps {
  query: string
  onQueryChange: (q: string) => void
  onClose: () => void
  onNavigate: (tabId: string) => void
}

export function SettingsSearch({ query, onQueryChange, onClose, onNavigate }: SettingsSearchProps) {
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const results = useMemo(() => {
    if (!query.trim()) return []
    const q = query.toLowerCase()
    return SEARCH_INDEX.filter(entry =>
      entry.settingLabel.toLowerCase().includes(q) ||
      entry.keywords.some(k => k.includes(q)) ||
      entry.tabLabel.toLowerCase().includes(q)
    ).slice(0, 8)
  }, [query])

  return (
    <motion.div
      className="settings-search-overlay"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={onClose}
    >
      <motion.div
        className="settings-search-modal"
        initial={{ opacity: 0, y: -20, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: -20, scale: 0.96 }}
        transition={{ duration: 0.15 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-search-input-row">
          <Search size={16} className="settings-search-icon" />
          <input
            ref={inputRef}
            className="settings-search-input"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="Search settings…"
            aria-label="Search settings"
          />
          <kbd className="settings-search-kbd">Esc</kbd>
        </div>

        {results.length > 0 && (
          <div className="settings-search-results" role="listbox">
            {results.map((entry, i) => (
              <button
                key={`${entry.tabId}-${i}`}
                className="settings-search-result"
                role="option"
                onClick={() => onNavigate(entry.tabId)}
              >
                <Settings size={14} className="settings-search-result-icon" />
                <div className="settings-search-result-text">
                  <span className="settings-search-result-label">{entry.settingLabel}</span>
                  <span className="settings-search-result-tab">{entry.tabLabel}</span>
                </div>
                <ArrowRight size={12} className="settings-search-result-arrow" />
              </button>
            ))}
          </div>
        )}

        {query && results.length === 0 && (
          <div className="settings-search-empty">
            No settings match "{query}"
          </div>
        )}
      </motion.div>
    </motion.div>
  )
}
```

```css
.settings-search-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.6);
  backdrop-filter: blur(4px);
  display: flex;
  justify-content: center;
  padding-top: 20vh;
  z-index: 1000;
}
.settings-search-modal {
  width: 480px;
  max-height: 400px;
  background: var(--panel-solid);
  border: 1px solid var(--card-border);
  border-radius: var(--rcard);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.5);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.settings-search-input-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--hair);
}
.settings-search-icon {
  flex: none;
  color: var(--text-dim);
}
.settings-search-input {
  flex: 1;
  background: transparent;
  border: none;
  outline: none;
  color: var(--text);
  font: inherit;
  font-size: 14px;
}
.settings-search-input::placeholder {
  color: var(--text-faint);
}
.settings-search-kbd {
  font-size: 10px;
  padding: 2px 6px;
  background: var(--hover);
  border: 1px solid var(--hair);
  border-radius: 4px;
  color: var(--text-faint);
}
.settings-search-results {
  overflow-y: auto;
  padding: 4px;
}
.settings-search-result {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 10px 12px;
  background: transparent;
  border: none;
  border-radius: var(--rsm);
  cursor: pointer;
  text-align: left;
  transition: background 0.1s;
}
.settings-search-result:hover {
  background: var(--hover);
}
.settings-search-result-icon {
  flex: none;
  color: var(--text-dim);
}
.settings-search-result-text {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.settings-search-result-label {
  font-size: 13px;
  color: var(--text);
}
.settings-search-result-tab {
  font-size: 11px;
  color: var(--text-faint);
}
.settings-search-result-arrow {
  flex: none;
  color: var(--text-faint);
}
.settings-search-empty {
  padding: 24px;
  text-align: center;
  font-size: 13px;
  color: var(--text-dim);
}
```

---

## 9. Import/Export

### Design

Located at the bottom of the About tab, or as a global action in the sidebar footer.

```tsx
// src/renderer/main/settings/components/ImportExport.tsx

import { useState, useRef } from 'react'
import { Download, Upload, AlertTriangle } from 'lucide-react'
import { motion, AnimatePresence } from 'framer-motion'

export function ImportExport() {
  const [showImportConfirm, setShowImportConfirm] = useState(false)
  const [importData, setImportData] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  async function handleExport() {
    const settings = await window.codexa.getSettings()
    const blob = new Blob([JSON.stringify(settings, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `codexa-settings-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  function handleImportSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      setImportData(reader.result as string)
      setShowImportConfirm(true)
    }
    reader.readAsText(file)
  }

  async function confirmImport() {
    if (!importData) return
    try {
      const parsed = JSON.parse(importData)
      await window.codexa.saveSettings(parsed)
      window.location.reload()
    } catch (err) {
      // Show error toast
    }
  }

  return (
    <div className="settings-io">
      <div className="settings-io-buttons">
        <button className="settings-io-btn" onClick={handleExport}>
          <Download size={14} />
          Export settings
        </button>
        <button className="settings-io-btn" onClick={() => fileInputRef.current?.click()}>
          <Upload size={14} />
          Import settings
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json"
          style={{ display: 'none' }}
          onChange={handleImportSelect}
        />
      </div>

      <AnimatePresence>
        {showImportConfirm && (
          <motion.div
            className="settings-io-confirm"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
          >
            <AlertTriangle size={16} className="settings-io-confirm-icon" />
            <div className="settings-io-confirm-text">
              <strong>Replace all settings?</strong>
              <p>This will overwrite your current configuration. This action cannot be undone.</p>
            </div>
            <div className="settings-io-confirm-actions">
              <button className="settings-io-btn danger" onClick={confirmImport}>
                Replace
              </button>
              <button className="settings-io-btn" onClick={() => setShowImportConfirm(false)}>
                Cancel
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
```

```css
.settings-io {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.settings-io-buttons {
  display: flex;
  gap: 8px;
}
.settings-io-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  background: var(--card-hi);
  border: 1px solid var(--card-border);
  border-radius: var(--rsm);
  color: var(--text);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.settings-io-btn:hover {
  background: var(--hover);
  border-color: rgba(95, 191, 199, 0.2);
}
.settings-io-btn.danger {
  background: var(--settings-danger);
  border-color: transparent;
  color: #fff;
}
.settings-io-btn.danger:hover {
  filter: brightness(1.1);
}
.settings-io-confirm {
  background: var(--settings-warning-soft);
  border: 1px solid rgba(245, 158, 11, 0.3);
  border-radius: var(--rcard);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow: hidden;
}
.settings-io-confirm-icon {
  color: var(--settings-warning);
}
.settings-io-confirm-text strong {
  font-size: 13px;
  color: var(--text);
}
.settings-io-confirm-text p {
  font-size: 12px;
  color: var(--text-dim);
  margin: 4px 0 0;
}
.settings-io-confirm-actions {
  display: flex;
  gap: 8px;
}
```

---

## 10. Validation & Feedback

### Auto-Save with Debounce

Every field change triggers an auto-save after a 300ms debounce. No "Save" button.

```typescript
// src/renderer/main/settings/useAutoSave.ts

import { useCallback, useRef, useEffect } from 'react'
import type { Settings, SettingsPatch } from '@shared/settings'

export function useAutoSave(settings: Settings | null, setSettings: (s: Settings) => void) {
  const timerRef = useRef<ReturnType<typeof setTimeout>>()
  const pendingRef = useRef<Partial<Settings> | null>(null)

  // Flush on unmount
  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
      if (pendingRef.current) {
        window.codexa.saveSettings(pendingRef.current as Settings)
      }
    }
  }, [])

  const save = useCallback((patch: Partial<Settings>) => {
    if (!settings) return

    const next = { ...settings, ...patch }
    setSettings(next)

    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(async () => {
      await window.codexa.saveSettings(next)
      showSaveIndicator()
    }, 300)
  }, [settings, setSettings])

  return { save }
}

function showSaveIndicator() {
  // Dispatch a custom event that the shell listens for
  window.dispatchEvent(new CustomEvent('codexa:settings-saved'))
}
```

### Save Indicator

A subtle "Saved" toast that appears in the bottom-right corner.

```tsx
// In SettingsShell.tsx
const [showSaved, setShowSaved] = useState(false)

useEffect(() => {
  const handler = () => {
    setShowSaved(true)
    setTimeout(() => setShowSaved(false), 1600)
  }
  window.addEventListener('codexa:settings-saved', handler)
  return () => window.removeEventListener('codexa:settings-saved', handler)
}, [])

// In JSX:
<AnimatePresence>
  {showSaved && (
    <motion.div
      className="settings-saved-toast"
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 10 }}
    >
      <Check size={13} />
      Saved
    </motion.div>
  )}
</AnimatePresence>
```

```css
.settings-saved-toast {
  position: fixed;
  bottom: 20px;
  right: 20px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  background: var(--panel-solid);
  border: 1px solid var(--settings-success);
  border-radius: var(--rsm);
  color: var(--settings-success);
  font-size: 12px;
  font-weight: 500;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
  z-index: 1000;
}
```

### Inline Validation Rules

```typescript
// src/renderer/main/settings/validation.ts

export const validators = {
  apiKey: (v: string) => {
    if (!v) return 'API key is required'
    if (v.length < 10) return 'API key seems too short'
    return null
  },
  baseUrl: (v: string) => {
    try { new URL(v) } catch { return 'Invalid URL' }
    return null
  },
  temperature: (v: number) => {
    if (v < 0 || v > 2) return 'Must be between 0 and 2'
    return null
  },
  maxTokens: (v: number) => {
    if (v < 256) return 'Minimum is 256 tokens'
    if (v > 1_000_000) return 'Maximum is 1,000,000 tokens'
    return null
  },
  mcpId: (v: string) => {
    if (!/^[a-z0-9-]+$/.test(v)) return 'Only lowercase letters, numbers, and hyphens'
    return null
  },
  telegramBotToken: (v: string) => {
    if (!v) return null // optional
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(v)) return 'Invalid bot token format'
    return null
  },
}
```

---

## 11. Dangerous Actions

### Confirm Dialog Component

```tsx
// src/renderer/main/settings/components/ConfirmDialog.tsx

import { motion, AnimatePresence } from 'framer-motion'
import { AlertTriangle, X } from 'lucide-react'

interface ConfirmDialogProps {
  open: boolean
  title: string
  description: string
  confirmLabel?: string
  cancelLabel?: string
  variant?: 'danger' | 'warning'
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialog({
  open, title, description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  variant = 'danger',
  onConfirm, onCancel
}: ConfirmDialogProps) {
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="settings-confirm-overlay"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onCancel}
        >
          <motion.div
            className={`settings-confirm-dialog ${variant}`}
            initial={{ opacity: 0, scale: 0.95, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 10 }}
            transition={{ duration: 0.15 }}
            onClick={(e) => e.stopPropagation()}
          >
            <button className="settings-confirm-close" onClick={onCancel}>
              <X size={14} />
            </button>
            <div className={`settings-confirm-icon ${variant}`}>
              <AlertTriangle size={20} />
            </div>
            <h3 className="settings-confirm-title">{title}</h3>
            <p className="settings-confirm-desc">{description}</p>
            <div className="settings-confirm-actions">
              <button className="settings-confirm-btn cancel" onClick={onCancel}>
                {cancelLabel}
              </button>
              <button className={`settings-confirm-btn ${variant}`} onClick={onConfirm}>
                {confirmLabel}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
```

```css
.settings-confirm-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.6);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2000;
}
.settings-confirm-dialog {
  position: relative;
  width: 380px;
  background: var(--panel-solid);
  border: 1px solid var(--card-border);
  border-radius: var(--rcard);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.5);
  padding: 24px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 12px;
}
.settings-confirm-dialog.danger {
  border-color: rgba(239, 68, 68, 0.3);
}
.settings-confirm-dialog.warning {
  border-color: rgba(245, 158, 11, 0.3);
}
.settings-confirm-close {
  position: absolute;
  top: 12px;
  right: 12px;
  background: none;
  border: none;
  color: var(--text-dim);
  padding: 4px;
  cursor: pointer;
}
.settings-confirm-icon {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
}
.settings-confirm-icon.danger {
  background: var(--settings-danger-soft);
  color: var(--settings-danger);
}
.settings-confirm-icon.warning {
  background: var(--settings-warning-soft);
  color: var(--settings-warning);
}
.settings-confirm-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
  margin: 0;
}
.settings-confirm-desc {
  font-size: 13px;
  color: var(--text-dim);
  line-height: 1.5;
  margin: 0;
  max-width: 32ch;
}
.settings-confirm-actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}
.settings-confirm-btn {
  padding: 8px 16px;
  border-radius: var(--rsm);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid transparent;
  transition: filter 0.15s, background 0.15s;
}
.settings-confirm-btn.cancel {
  background: var(--card-hi);
  border-color: var(--hair);
  color: var(--text);
}
.settings-confirm-btn.cancel:hover {
  background: var(--hover);
}
.settings-confirm-btn.danger {
  background: var(--settings-danger);
  color: #fff;
}
.settings-confirm-btn.danger:hover {
  filter: brightness(1.1);
}
.settings-confirm-btn.warning {
  background: var(--settings-warning);
  color: #000;
}
.settings-confirm-btn.warning:hover {
  filter: brightness(1.1);
}
```

### Destructive Actions Registry

```typescript
// Actions that require confirmation before execution
export const DESTRUCTIVE_ACTIONS = {
  'mcp.remove': {
    title: 'Remove MCP server?',
    description: 'This will disconnect the server and remove its configuration. You can reinstall it from the marketplace later.',
    variant: 'danger' as const,
    confirmLabel: 'Remove',
  },
  'settings.import': {
    title: 'Replace all settings?',
    description: 'This will overwrite your current configuration with the imported file. This action cannot be undone.',
    variant: 'danger' as const,
    confirmLabel: 'Replace',
  },
  'settings.reset': {
    title: 'Reset all settings?',
    description: 'Restore all settings to their default values. Your API keys will be preserved.',
    variant: 'warning' as const,
    confirmLabel: 'Reset',
  },
  'provider.clear-key': {
    title: 'Clear API key?',
    description: 'You will need to re-enter your API key to use any AI features.',
    variant: 'warning' as const,
    confirmLabel: 'Clear',
  },
}
```

---

## 12. Implementation Plan

### File Structure

```
src/renderer/main/settings/
├── SettingsShell.tsx              # Top-level two-panel layout
├── settings.css                   # Shell + layout styles
├── types.ts                       # Tab registry, shared types
├── useAutoSave.ts                 # Auto-save hook with debounce
├── useSettings.ts                 # Settings state + patch helpers
├── validation.ts                  # Validators for all fields
├── model-catalog.ts               # Model catalog for picker
│
├── components/
│   ├── SettingsField.tsx          # Field wrapper (label + hint + error)
│   ├── SettingsInput.tsx          # Text/number/password input
│   ├── SettingsToggle.tsx         # Toggle switch
│   ├── SettingsSlider.tsx         # Range slider
│   ├── SettingsSelect.tsx         # Dropdown select
│   ├── SettingsSection.tsx        # Collapsible section
│   ├── ModelPicker.tsx            # Rich model dropdown
│   ├── ConfirmDialog.tsx          # Danger/warning confirm
│   ├── SettingsBreadcrumb.tsx     # Breadcrumb for nested views
│   ├── ImportExport.tsx           # Import/export controls
│   └── components.css             # All component styles
│
├── ProviderSettings.tsx           # API key, model, tokens
├── VoiceSettings.tsx              # TTS, STT, wake word, preview
├── WorkspaceSettings.tsx          # Per-workspace customization
├── AppearanceSettings.tsx         # Theme, accent, glass, font
├── PermissionsSettings.tsx        # Tool approval policies
├── McpSettingsPanel.tsx           # Unified MCP management + marketplace
├── TelegramSettings.tsx           # Bot token, allowed chats
├── AboutSettings.tsx              # Version, credits, links, import/export
│
├── SettingsSearch.tsx             # Cmd+K search overlay
└── settings-search.css            # Search overlay styles
```

### State Management

Use a single `useSettings` hook that wraps the IPC round-trip:

```typescript
// src/renderer/main/settings/useSettings.ts

import { useState, useEffect, useCallback } from 'react'
import type { Settings, SettingsPatch } from '@shared/settings'

export function useSettings() {
  const [settings, setSettings] = useState<Settings | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    window.codexa.getSettings().then((s) => {
      setSettings(s)
      setLoading(false)
    })
    const off = window.codexa.onSettingsChanged(setSettings)
    return off
  }, [])

  const patch = useCallback((section: keyof Settings, values: Partial<Settings[keyof Settings]>) => {
    setSettings((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        [section]: { ...prev[section], ...values }
      }
    })
  }, [])

  return { settings, loading, patch }
}
```

### Migration Strategy

1. **Phase 1** — Create `settings/` directory, move `Settings.tsx` → `settings/SettingsShell.tsx`. Extract sections into lazy-loaded components. Keep the old file as a re-export wrapper.
2. **Phase 2** — Build form components (`SettingsField`, `SettingsInput`, `SettingsToggle`, `SettingsSlider`, `SettingsSelect`). Replace raw `<input>` and `<select>` in each section.
3. **Phase 3** — Build `ModelPicker` with curated catalog. Replace raw model text inputs.
4. **Phase 4** — Build `SettingsSearch` overlay with search index.
5. **Phase 5** — Build voice preview with waveform visualization.
6. **Phase 6** — Unify `McpSettings` + `McpMarketplace` into `McpSettingsPanel`.
7. **Phase 7** — Build `ConfirmDialog` and apply to all destructive actions.
8. **Phase 8** — Build `ImportExport` and add to About section.
9. **Phase 9** — Add `useAutoSave` and replace all explicit save buttons.
10. **Phase 10** — Polish: animations, skeleton loaders, keyboard navigation.

### CSS Token Additions

Add these to `dashboard.css :root`:

```css
/* Settings tokens — append to existing :root in dashboard.css */
--settings-sidebar-width: 220px;
--settings-sidebar-bg: var(--sidebar-bg);
--settings-sidebar-active: var(--sidebar-active);
--settings-sidebar-hover: var(--sidebar-hover);
--settings-section-gap: 24px;
--settings-field-gap: 16px;
--settings-label-color: var(--text-dim);
--settings-hint-color: var(--text-faint);
--settings-danger: #ef4444;
--settings-danger-soft: rgba(239, 68, 68, 0.12);
--settings-success: #22c55e;
--settings-success-soft: rgba(34, 197, 94, 0.12);
--settings-warning: #f59e0b;
--settings-warning-soft: rgba(245, 158, 11, 0.12);
```

### Dependencies

- **framer-motion** (already installed) — for all animations
- **lucide-react** (already installed) — for all icons
- **zod** (already installed) — for runtime validation
- No new dependencies required

---

*End of design document.*
