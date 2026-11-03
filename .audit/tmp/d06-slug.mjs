console.log('encodeURIComponent("..") =', JSON.stringify(encodeURIComponent('..')))
console.log('encodeURIComponent(".") =', JSON.stringify(encodeURIComponent('.')))
const encodeSlugPath = (slug) => (slug ?? '').split('/').filter(s => s.length>0).map(s => encodeURIComponent(s)).join('/')
for (const s of ['../../evil', '..%2F..%2Fevil', 'acme/../../secret', 'a/b']) {
  const p = encodeSlugPath(s)
  const u = new URL(`https://clawhub.ai/api/v1/skills/${p}/file?path=SKILL.md`)
  console.log(`slug=${JSON.stringify(s)} -> path=${p} -> resolved=${u.pathname}`)
}
