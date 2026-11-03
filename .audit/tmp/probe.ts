import { fitTextToTokens, volatileBudgetFor, volatileAllowanceFor, initialContextBudgetFor, digestBudgetFor, budgetVolatileBlocks } from '../../src/main/agent/context/volatileBudget'
import { tokenService } from '../../src/main/provider/TokenService'
import { buildSessionHandoff } from '../../src/main/agent/context/handoff'
import { isTrivialTurn } from '../../src/main/agent/context/triviality'

const t = (s: string) => tokenService.countText(s)

console.log('--- A: fitTextToTokens budget conformance ---')
const mk = (n: number) => 'x'.repeat(n)
for (const limit of [10, 50, 100, 500, 1000, 3000]) {
  const text = mk(limit * 6)
  const out = fitTextToTokens(text, limit, tokenService)
  console.log(`limit=${limit} inTok=${t(text)} outTok=${t(out)} within=${t(out) <= limit}`)
}

console.log('\n--- B: fitTextToTokens head/tail integrity ---')
const prose = 'HEAD_MARKER_' + mk(200) + '_TAIL_MARKER'
const outB = fitTextToTokens(prose, 20, tokenService)
console.log('out=', JSON.stringify(outB))
console.log('keeps head:', outB.includes('HEAD_MARKER'), 'keeps tail:', outB.includes('TAIL_MARKER'))

console.log('\n--- C: handoff budget conformance ---')
const handoff = buildSessionHandoff({ digest: mk(4000), budget: 1100 })
console.log('handoff tokens =', t(handoff), 'budget = 1100, within =', t(handoff) <= 1100)
const handoff2 = buildSessionHandoff({ digest: mk(4000), budget: 5000 })
console.log('handoff(5000) tokens =', t(handoff2), 'within =', t(handoff2) <= 5000)

console.log('\n--- D: volatileAllowanceFor vs volatileBudgetFor (large window) ---')
for (const win of [200000, 1000000]) {
  const vb = volatileBudgetFor(win)
  const allow = volatileAllowanceFor(win, 5300)
  console.log(`win=${win} volatileBudgetFor=${vb} allowance(prompt=5300)=${allow}`)
}

console.log('\n--- E: triviality false positives ---')
for (const s of ['ok', 'yes', 'no', 'done', 'sure', 'go on', 'continue', 'thanks', 'k', 'good', 'fine', 'nice', 'cool', 'great', 'yep', 'nope']) {
  console.log(JSON.stringify(s), '->', isTrivialTurn(s))
}
