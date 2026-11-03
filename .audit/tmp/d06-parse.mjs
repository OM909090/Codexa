const headerRe = /^###\s+"(.*?)"(?:\s+[—-]\s+(\d+)\s+result)?/
const cases = [
  '### "how to use "quotes" in markdown" — 3 result(s), most-relevant & fresh first',
  '### "line one\nline two" — 2 result(s)',
  '### "plain" — 12 result(s), most-relevant & fresh first'
]
for (const c of cases) {
  const lines = c.split('\n')
  console.log('INPUT:', JSON.stringify(c))
  for (const l of lines) {
    const m = headerRe.exec(l)
    console.log('  line', JSON.stringify(l), '=>', m ? JSON.stringify({q:m[1], n:m[2]}) : 'NO MATCH')
  }
}
