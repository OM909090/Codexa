import { fitTextToTokens } from '../../src/main/agent/context/volatileBudget'
import { tokenService } from '../../src/main/provider/TokenService'
const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
let hits = 0
let firstMsg = ''
for (let n = 1; n < 400; n++) {
  // text with emoji sprinkled at odd positions
  const text = ('😀' + 'a'.repeat(n)).repeat(3)
  for (const limit of [5, 12, 25, 40, 77, 150, 333, 900]) {
    const out = fitTextToTokens(text, limit, tokenService)
    if (lone.test(out)) {
      hits++
      if (!firstMsg) firstMsg = `n=${n} limit=${limit} out=${JSON.stringify(out.slice(0, 60))}`
    }
  }
}
console.log('lone-surrogate hits =', hits)
console.log(firstMsg)
