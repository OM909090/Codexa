import { fitTextToTokens } from '../../src/main/agent/context/volatileBudget'
import { tokenService } from '../../src/main/provider/TokenService'
import { isTrivialTurn } from '../../src/main/agent/context/triviality'

console.log('--- F: surrogate pair split by head truncation ---')
// A leading emoji (2 UTF-16 code units) followed by text; the head cut lands
// between the high and low surrogate when the char count is odd.
const emoji = '😀' // U+1F600
const text = emoji + 'A'.repeat(200)
for (const limit of [10, 20, 30, 40, 60, 80]) {
  const out = fitTextToTokens(text, limit, tokenService)
  const hasLoneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out)
  console.log(`limit=${limit} loneSurrogate=${hasLoneSurrogate} out=${JSON.stringify(out.slice(0, 40))}`)
}

console.log('\n--- G: handoff oneLine truncation surrogate ---')
import { buildSessionHandoff } from '../../src/main/agent/context/handoff'
const h = buildSessionHandoff({ digest: '😀'.repeat(200) })
const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(h)
console.log('handoff lone surrogate =', lone)
console.log(JSON.stringify(h.slice(0, 160)))

console.log('\n--- H: does the assembler drop memory blocks on a NON-fresh trivial turn? ---')
console.log("isTrivialTurn('yes') =", isTrivialTurn('yes'))
console.log("isTrivialTurn('ok') =", isTrivialTurn('ok'))
console.log("isTrivialTurn('no') =", isTrivialTurn('no'))
console.log("isTrivialTurn('great') =", isTrivialTurn('great'))
console.log("isTrivialTurn('fix it') =", isTrivialTurn('fix it'))
console.log("isTrivialTurn('run the tests') =", isTrivialTurn('run the tests'))
console.log("isTrivialTurn('add a test for auth') =", isTrivialTurn('add a test for auth'))
console.log("isTrivialTurn('ship it') =", isTrivialTurn('ship it'))
console.log("isTrivialTurn('do it') =", isTrivialTurn('do it'))
