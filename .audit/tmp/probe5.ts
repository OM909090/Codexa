import { fitTextToTokens } from '../../src/main/agent/context/volatileBudget'
import { tokenService } from '../../src/main/provider/TokenService'
const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const text = ('😀' + 'a'.repeat(64)).repeat(3)
for (const limit of [5, 12, 25, 40, 77, 150, 333, 900, 3000]) {
  const out = fitTextToTokens(text, limit, tokenService)
  const m = lone.exec(out)
  console.log(`limit=${limit} lone=${!!m} idx=${m?.index} ctx=${m ? JSON.stringify(out.slice(Math.max(0,m.index-5), m.index+6)) : ''}`)
}
