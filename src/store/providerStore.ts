import { create } from 'zustand'
import { ProviderType, ProviderConfig } from '../llm/types'

interface ProviderStore {
  providers: Record<ProviderType, ProviderConfig | null>
  validationStatus: Record<ProviderType, 'unknown' | 'valid' | 'invalid' | 'validating'>

  setProvider: (type: ProviderType, config: ProviderConfig) => void
  removeProvider: (type: ProviderType) => void
  setValidationStatus: (type: ProviderType, status: 'unknown' | 'valid' | 'invalid' | 'validating') => void
  getProvider: (type: ProviderType) => ProviderConfig | null
}

const allTypes: ProviderType[] = ['anthropic', 'openai', 'openrouter', 'custom']

const initialProviders = {} as Record<ProviderType, ProviderConfig | null>
const initialValidation = {} as Record<ProviderType, 'unknown' | 'valid' | 'invalid' | 'validating'>
for (const t of allTypes) {
  initialProviders[t] = null
  initialValidation[t] = 'unknown'
}

export const useProviderStore = create<ProviderStore>((set, get) => ({
  providers: { ...initialProviders },
  validationStatus: { ...initialValidation },

  setProvider: (type, config) =>
    set((s) => ({
      providers: { ...s.providers, [type]: config },
    })),

  removeProvider: (type) =>
    set((s) => ({
      providers: { ...s.providers, [type]: null },
      validationStatus: { ...s.validationStatus, [type]: 'unknown' },
    })),

  setValidationStatus: (type, status) =>
    set((s) => ({
      validationStatus: { ...s.validationStatus, [type]: status },
    })),

  getProvider: (type) => get().providers[type],
}))
