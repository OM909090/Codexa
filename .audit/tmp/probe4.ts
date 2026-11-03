import { frameUntrusted } from '../../src/shared/untrusted'
import { tokenService } from '../../src/main/provider/TokenService'
const t = (s: string) => tokenService.countText(s)

console.log('--- I: frameUntrusted overhead per block ---')
const samples = ['hello', 'x'.repeat(200), 'a b c '.repeat(50)]
for (const s of samples) {
  const framed = frameUntrusted('knowledge', s)
  console.log(`raw=${t(s)} framed=${t(framed)} overhead=${t(framed) - t(s)}`)
}

console.log('\n--- J: lone surrogate minimal repro ---')
import { fitTextToTokens } from '../../src/main/agent/context/volatileBudget'
const text = ('😀' + 'a'.repeat(64)).repeat(3)
const out = fitTextToTokens(text, 40, tokenService)
console.log('out codes:', Array.from(out.slice(0, 8)).map(c => c.codePointAt(0)!.toString(16)))
console.log('contains U+FFFD:', out.includes('\uFFFD'))
console.log(JSON.stringify(out.slice(0, 50)))
