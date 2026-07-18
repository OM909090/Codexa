/**
 * Map a WhatsApp JID to phone + country metadata.
 *
 * Real WhatsApp phone JIDs look like `<E164 digits>@s.whatsapp.net`. The new
 * privacy "LID" addressing (`<id>@lid`) is NOT a phone number, so country can't
 * be derived for those. We match the longest calling-code prefix to a country.
 */

interface Country {
  name: string
  flag: string
}

// Calling code → country (longest-prefix match). Covers the common set; codes
// not listed fall back to "Unknown" but still display the raw number.
const CALLING_CODES: Record<string, Country> = {
  '1': { name: 'US/Canada', flag: '🇺🇸' },
  '7': { name: 'Russia/Kazakhstan', flag: '🇷🇺' },
  '20': { name: 'Egypt', flag: '🇪🇬' },
  '27': { name: 'South Africa', flag: '🇿🇦' },
  '30': { name: 'Greece', flag: '🇬🇷' },
  '31': { name: 'Netherlands', flag: '🇳🇱' },
  '32': { name: 'Belgium', flag: '🇧🇪' },
  '33': { name: 'France', flag: '🇫🇷' },
  '34': { name: 'Spain', flag: '🇪🇸' },
  '36': { name: 'Hungary', flag: '🇭🇺' },
  '39': { name: 'Italy', flag: '🇮🇹' },
  '40': { name: 'Romania', flag: '🇷🇴' },
  '41': { name: 'Switzerland', flag: '🇨🇭' },
  '43': { name: 'Austria', flag: '🇦🇹' },
  '44': { name: 'United Kingdom', flag: '🇬🇧' },
  '45': { name: 'Denmark', flag: '🇩🇰' },
  '46': { name: 'Sweden', flag: '🇸🇪' },
  '47': { name: 'Norway', flag: '🇳🇴' },
  '48': { name: 'Poland', flag: '🇵🇱' },
  '49': { name: 'Germany', flag: '🇩🇪' },
  '51': { name: 'Peru', flag: '🇵🇪' },
  '52': { name: 'Mexico', flag: '🇲🇽' },
  '53': { name: 'Cuba', flag: '🇨🇺' },
  '54': { name: 'Argentina', flag: '🇦🇷' },
  '55': { name: 'Brazil', flag: '🇧🇷' },
  '56': { name: 'Chile', flag: '🇨🇱' },
  '57': { name: 'Colombia', flag: '🇨🇴' },
  '58': { name: 'Venezuela', flag: '🇻🇪' },
  '60': { name: 'Malaysia', flag: '🇲🇾' },
  '61': { name: 'Australia', flag: '🇦🇺' },
  '62': { name: 'Indonesia', flag: '🇮🇩' },
  '63': { name: 'Philippines', flag: '🇵🇭' },
  '64': { name: 'New Zealand', flag: '🇳🇿' },
  '65': { name: 'Singapore', flag: '🇸🇬' },
  '66': { name: 'Thailand', flag: '🇹🇭' },
  '81': { name: 'Japan', flag: '🇯🇵' },
  '82': { name: 'South Korea', flag: '🇰🇷' },
  '84': { name: 'Vietnam', flag: '🇻🇳' },
  '86': { name: 'China', flag: '🇨🇳' },
  '90': { name: 'Turkey', flag: '🇹🇷' },
  '91': { name: 'India', flag: '🇮🇳' },
  '92': { name: 'Pakistan', flag: '🇵🇰' },
  '93': { name: 'Afghanistan', flag: '🇦🇫' },
  '94': { name: 'Sri Lanka', flag: '🇱🇰' },
  '95': { name: 'Myanmar', flag: '🇲🇲' },
  '98': { name: 'Iran', flag: '🇮🇷' },
  '212': { name: 'Morocco', flag: '🇲🇦' },
  '213': { name: 'Algeria', flag: '🇩🇿' },
  '216': { name: 'Tunisia', flag: '🇹🇳' },
  '218': { name: 'Libya', flag: '🇱🇾' },
  '220': { name: 'Gambia', flag: '🇬🇲' },
  '233': { name: 'Ghana', flag: '🇬🇭' },
  '234': { name: 'Nigeria', flag: '🇳🇬' },
  '237': { name: 'Cameroon', flag: '🇨🇲' },
  '249': { name: 'Sudan', flag: '🇸🇩' },
  '250': { name: 'Rwanda', flag: '🇷🇼' },
  '251': { name: 'Ethiopia', flag: '🇪🇹' },
  '254': { name: 'Kenya', flag: '🇰🇪' },
  '255': { name: 'Tanzania', flag: '🇹🇿' },
  '256': { name: 'Uganda', flag: '🇺🇬' },
  '260': { name: 'Zambia', flag: '🇿🇲' },
  '263': { name: 'Zimbabwe', flag: '🇿🇼' },
  '351': { name: 'Portugal', flag: '🇵🇹' },
  '352': { name: 'Luxembourg', flag: '🇱🇺' },
  '353': { name: 'Ireland', flag: '🇮🇪' },
  '354': { name: 'Iceland', flag: '🇮🇸' },
  '355': { name: 'Albania', flag: '🇦🇱' },
  '358': { name: 'Finland', flag: '🇫🇮' },
  '359': { name: 'Bulgaria', flag: '🇧🇬' },
  '370': { name: 'Lithuania', flag: '🇱🇹' },
  '371': { name: 'Latvia', flag: '🇱🇻' },
  '372': { name: 'Estonia', flag: '🇪🇪' },
  '380': { name: 'Ukraine', flag: '🇺🇦' },
  '381': { name: 'Serbia', flag: '🇷🇸' },
  '385': { name: 'Croatia', flag: '🇭🇷' },
  '386': { name: 'Slovenia', flag: '🇸🇮' },
  '420': { name: 'Czechia', flag: '🇨🇿' },
  '421': { name: 'Slovakia', flag: '🇸🇰' },
  '880': { name: 'Bangladesh', flag: '🇧🇩' },
  '886': { name: 'Taiwan', flag: '🇹🇼' },
  '961': { name: 'Lebanon', flag: '🇱🇧' },
  '962': { name: 'Jordan', flag: '🇯🇴' },
  '963': { name: 'Syria', flag: '🇸🇾' },
  '964': { name: 'Iraq', flag: '🇮🇶' },
  '965': { name: 'Kuwait', flag: '🇰🇼' },
  '966': { name: 'Saudi Arabia', flag: '🇸🇦' },
  '967': { name: 'Yemen', flag: '🇾🇪' },
  '968': { name: 'Oman', flag: '🇴🇲' },
  '970': { name: 'Palestine', flag: '🇵🇸' },
  '971': { name: 'UAE', flag: '🇦🇪' },
  '972': { name: 'Israel', flag: '🇮🇱' },
  '973': { name: 'Bahrain', flag: '🇧🇭' },
  '974': { name: 'Qatar', flag: '🇶🇦' },
  '975': { name: 'Bhutan', flag: '🇧🇹' },
  '977': { name: 'Nepal', flag: '🇳🇵' },
  '992': { name: 'Tajikistan', flag: '🇹🇯' },
  '994': { name: 'Azerbaijan', flag: '🇦🇿' },
  '995': { name: 'Georgia', flag: '🇬🇪' },
  '998': { name: 'Uzbekistan', flag: '🇺🇿' }
}

export interface JidMeta {
  /** True for `@lid` (privacy ID) — not a phone number. */
  isLid: boolean
  /** Bare digits of a real phone JID. */
  phone?: string
  country?: string
  flag?: string
  /** Best display string for the number (formatted `+…`, or LID label). */
  display: string
}

export function jidMeta(jid: string): JidMeta {
  // Drop the `:device` suffix BEFORE extracting digits — a JID like
  // `15551234567:12@s.whatsapp.net` would otherwise fold the device id (12)
  // into the phone number, producing a wrong/overlong number and a mis-matched
  // country code.
  const userPart = (jid.split('@')[0] ?? jid).split(':')[0] ?? ''
  if (jid.endsWith('@lid')) {
    // A LID is an anonymous id, NOT a phone number. Never derive a country/
    // number from it (that was the "wrong country" bug) — the bridge resolves
    // the real phone JID separately when WhatsApp provides the mapping.
    return { isLid: true, display: 'WhatsApp ID' }
  }
  // Phone JID (`@s.whatsapp.net`) or anything numeric.
  const digits = userPart.replace(/\D/g, '')
  const country = matchCountry(digits)
  return {
    isLid: false,
    phone: digits,
    country: country?.name,
    flag: country?.flag,
    display: `+${digits}`
  }
}

/** Longest-prefix calling-code match (try 3 then 2 then 1 digit). */
function matchCountry(digits: string): Country | undefined {
  for (let len = 3; len >= 1; len--) {
    const code = digits.slice(0, len)
    const hit = CALLING_CODES[code]
    if (hit) return hit
  }
  return undefined
}
