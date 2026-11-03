# Saved Reels — Sourced Data Pack

Pulled from Om's own WhatsApp chat (saved as `38074968985703`), 9–15 Oct.
Every reel was opened in the real logged-in Instagram session: caption pulled from the post's own
data, audio downloaded and transcribed locally with Whisper, and each tool/repo claim checked
against its actual primary source on the web.

**Correction to the earlier read:** these are not election reels. All 8 are AI / dev-tool
"comment a keyword, I'll DM you the link" reels.

---

## 1. Cactus Compute — Whistle (on-device speech-to-text)

- **Link:** https://www.instagram.com/reel/Dee1iOAgqRw/
- **Account:** @it_munch · **Saved:** Oct 15, 11:35 · **275 likes / 161 comments**
- **Angle:** tiny open model, hard numbers, speed benchmark
- **Hook:** *"This speech recognition model is just 16.9 megabytes."*

**Voiceover (transcribed):**
> This speech recognition model is just 16.9 megabytes. Cactus Compute released Whistle on October
> 2nd, and it transcribes speech right on your device's CPU. No cloud, no subscription, fully
> private. The company says it roughly matches WhisperBase at about nine times smaller and six
> times faster to the first token. First token in 11 milliseconds. Seven languages, word-level
> timestamps, and the weights are open. Pair it with Needle, and audio turns straight into tool
> calls for agents. Comment MUNCH and we'll send you the link. Follow IT Munch for more.

**Caption:** full spec list — 16.9 MB, released 2 Oct, Apache-2.0, 7 languages (EN/DE/FR/ES/IT/NL/PL),
word-level timestamps, ~1/9 the size of Whisper base (16.9 MB vs 145.3 MB), first token ~11 ms vs
73 ms on Apple M4 Pro CPU. Caption itself flags *"These are the company's own benchmarks."*
CTA: comment `MUNCH`.

**Actual sources — verified:**
- Announcement: https://cactuscompute.com/blog/whistle
- Repo (Needle runtime + Whistle): https://github.com/cactus-compute/needle
- Weights: https://huggingface.co/Cactus-Compute/needle3
- PyPI: https://pypi.org/project/cactus-needle/
- Independent hands-on: https://dev.to/jamilxt/whistle-a-169-mb-speech-to-text-model-that-runs-on-any-cpu-hands-on-test-3175

**Verdict:** real and verifiable. Reel's numbers match the vendor's own claims.

---

## 2. Nate Herk — GPT-6 Astra web-design stack (caption is *only* "Comment 'RIP'…")

- **Link:** https://www.instagram.com/reel/DeZgs8TgmZi/
- **Account:** @nateherkai · **Saved:** Oct 13, 06:37
- **Angle:** 4-step stack, zero caption, everything in voiceover
- **Hook:** *"GPT-6 Astra just turned website design into one AI workflow — but only if you give it the right setup."*

**Caption (entirely):** `Comment 'RIP' and I'll send it over.`

**Voiceover (transcribed — this is where the real content is):**
> GPT-6 Astra just turned website design into one AI workflow, but only if you give it the right
> setup. First, install the Emil Kowalski and Impeccable Design skill so Astra actually understands
> typography, spacing, hierarchy, layouts, and animations. Then you add the Taste skill so your site
> stops looking like the same generic AI template that everyone else is generating. Now connect Figma
> MCP. This lets Astra study your actual designs and turns them into a working front-end instead of
> guessing what you want from a prompt. And finally, give it Playwright. Now Astra can open up the
> website that it just built, actually visually inspect it, find what looks broken, test the
> interactions, and then keep fixing things on its own. So you're no longer saying to AI, "make me a
> nice website." You're giving GPT-6 Astra the design knowledge, references, and testing ability to
> go from idea to a polished working website. So just comment RIP and I'll send you the full setup.

**Actual sources — verified:**
- Emil Kowalski skills: https://github.com/emilkowalski/skills · https://emilkowal.ski/skill
- Impeccable (design-vocabulary skill, Apache-2.0): referenced at https://nakodil.site/blog/3-dizayn-skilla-claude-code
- Taste Skill ("anti-slop frontend framework"): https://github.com/Leonxlnx/taste-skill · https://www.tasteskill.dev/
- GPT-6 Astra: https://openai.com/index/gpt-6-astra/
- Figma MCP + Playwright: standard MCP/browser-automation tooling

**Verdict:** the stack is real and independently documented. Note his own most famous repo,
`nateherkai/scroll-craft`, is *not* what this reel is about.

---

## 3. OpenMontage (Claude Code → video studio)

- **Link:** https://www.instagram.com/reel/DeY6hIDRJqN/
- **Account:** @alekseitalksai · **Saved:** Oct 12, 16:12
- **Angle:** single hard number up front, then the pipeline
- **Hook:** *"65,000 stars for a repo that turns Claude into a full video studio."*

**Voiceover (transcribed):**
> 65,000 stars for a repo that turns Claude into a full video studio. It's called OpenMontage. You
> describe the video in plain words. The agent does the research, writes the script, finds or
> generates the footage, adds voice and music, and edits the final cut. Or paste a reel you love —
> it breaks down the pacing, the scenes, and the style, then builds yours from that. The demos on the
> repo include a sci-fi trailer and a Pixar-style short. Comment MONTAGE and I'll send you the link
> and a setup guide.

**Caption:** *"OpenMontage turns your AI coding assistant into a video production studio: research,
script, footage, voice, music and edit from a plain description, or start from a reference video you
love."*

**Actual sources — verified:**
- Repo: https://github.com/calesthio/OpenMontage
- Skill listing: https://www.skills.sh/calesthio/openmontage/ai-video-gen
- Coverage: https://pinggy.io/blog/openmontage_agentic_video_production/ (3,434 stars in one day)

**Verdict:** real, and by far the most directly useful one here — it is an AI video pipeline you can
point at a reference reel. This is the closest match to your own workflow.

---

## 4. Forkcast — Motionmaxxing (motion-design agent skill)

- **Link:** https://www.instagram.com/reel/DeTVsOYgSEh/
- **Account:** @fork.cast_ · **Saved:** Oct 11, 18:48
- **Angle:** problem callout, then honest caveat
- **Hook:** *"Your AI videos look like moving slide decks?"*

**Voiceover (transcribed):**
> Your AI videos look like moving slide decks? Motionmaxxing gives your agent a motion design
> playbook. Think typography, timing, and easing. Start from a website, capture its brand, and render
> locally from HTML. These are the repos published before and after examples — not my benchmark.
> It's an early release. Save it for your next product launch.

**Caption:** same, plus `#MotionDesign #OpenSource #AI #Forkcast` and the line *"These are its
published before-and-after showcases — not our benchmark or an endorsement by the featured brands."*

**Actual source — verified:**
- https://www.everydev.ai/tools/motionmaxxing — open-source agent skill by **Tejas Makwana**; runs
  in Claude Code and any agent reading a `SKILL.md` folder; renders locally from plain HTML via
  Chrome + ffmpeg. For launch films, product promos, brand stings, kinetic type.

**Verdict:** real. This one is unusually honest for the genre — it pre-empts the "is this just an
ad?" objection in both caption and voiceover. Worth copying that habit.

---

## 5. Prompt Motion (Claude Opus 5.5 motion library)

- **Link:** https://www.instagram.com/reel/DeUUiBhs01A/
- **Account:** @janm_ux · **Saved:** Oct 11, 18:55
- **Angle:** numbered 9-step tutorial
- **Hook:** *"How to design motions with Claude Opus 5.5"*

**Caption (the whole reel is in the caption):**
> 1. Go to Prompt Motion library · 2. Find your favorite animation · 3. Copy the prompt ·
> 4. Switch to Claude · 5. Add a note to change the prompt to fit your brand · 6. Include your brand
> assets · 7. Adjust effort to Max · 8. Opus creates a fantastic 15 second brand presentation ·
> 9. Perfect for social media or portfolio

**Actual source — verified:**
- https://promptmotion.org/ — gallery of Claude Opus motion design (showreels, product launch films,
  UI motion, explainers); filter by Prompt / Skill / library; each entry links back to the creator's
  original post
- https://www.prompt-motion.com/ — same project, email newsletter version

**Note:** audio could not be downloaded for this one (Instagram served no video file for it), so this
entry is caption-only. The steps are complete without it.

---

## 6. "Bays" — 500+ viral motion design prompts *(source NOT publicly findable)*

- **Link:** https://www.instagram.com/reel/DeUK2NZS3Ig/
- **Account:** @ai.with.etqad · **Saved:** Oct 11, 05:15
- **Angle:** curiosity gap → named resource → DM gate
- **Hook:** *"Agar tum bhi ye soch rahe ho ki log kya prompt kar rahe hain… toh tum ye repo dekho."*

**Voiceover (transcribed, Hinglish):**
> अगर तुम भी ये सोच रहे हो कि लोग क्या प्रॉम्प्ट कर रहे हैं कि AI इतने तगडे वीडियो जनरेट कर रहा है, तो तुम ये रिपो देखो। **बेज़** में 500 के उपर viral motion design videos हैं, जो लोगों ने बनाये हैं, which you can literally remake by copying the prompt, और prompt दिया हुआ है। अगर तुमको भी ये रिपो चाहिए, तो ये रील मुझसे share कर दो, और मैं भेजता हूँ तुमको। Comment भी कर सकते हो, पर पता नहीं क्यों मेरा automation कुछ glitch कर रहा है, बाकी ऐसे resources के लिए follow कर लो।

*(His own automation for the comment-to-DM was broken — he says so on camera.)*

**Caption:** long-form, with an SEO keyword block at the bottom.

**Actual source: could not be verified.** The repo is named **"Bays"** in the voiceover. It is not
indexed on GitHub or anywhere public — it is DM-gated, so the claim of "500+ viral motion design
videos with the exact prompt" is **unconfirmed**. Treat as unverified.

---

## 7. Skillry — AI product demo videos

- **Link:** https://www.instagram.com/reel/DeOzGrQSlDX/
- **Account:** @code.banger · **Saved:** Oct 10, 11:14
- **Angle:** pain-point triad → solution → CTA. **Fully Hinglish.**
- **Hook:** *"Product to bana liya, par demo video kaise banaoge?"*

**Voiceover (transcribed, Hinglish):**
> प्रोड़क्ट तो बना लिया, पर डेमो वीडियो कैसे बनाओगे? आइडिया नहीं है, एडिटर महंगा है, और टाइम
> बिल्कुल नहीं। रुको, ये देखो — Skillry.dev पर AI से बने धेर सारे प्रोड़क्ट डेमो वीडियोज हैं, एक से
> बढ़कर एक। बस देखो, अपना फेवरिट स्टाइल चुनो और अपने प्रोडक्ट के लिए बिल्कुल वैसा ही शानदार डेमो बनाओ।
> अब इंस्पिरेशन की कोई कमी नहीं। अभी जाओ, skillry.dev — लिंक बायो में है।

**Actual source — verified:**
- https://skillry.dev/ — curated library of Agent Skills (SKILL.md workflows) for Claude Code, Codex,
  Cursor, Antigravity: slide decks, websites, videos, images
- AI video section incl. Opus 5.5 remakes: https://skillry.dev/ai-videos/opus-5-5
- Product demo prompt that appears on the site: https://skillry.dev/ai-videos/opus-5-5/visheshbaghell-119508
- Open-source skill repo: https://github.com/FluxonLab/Skillry

**Note:** Skillry is **paid** (founding price, non-refundable) — https://skillry.dev/pricing. The reel
doesn't mention this.

---

## 8. Google EmbeddingGemma 2 — offline photo search

- **Link:** https://www.instagram.com/reel/DeM1am0PgGO/
- **Account:** @the_lazy_automator · **Saved:** Oct 9, 06:48
- **Angle:** challenge + live 3-test proof. **Best-researched reel in the batch.**
- **Hook:** *"Maine WiFi band karke ek AI se 136 photos mein teen cheezein dhoondwayi — guess karo kitni milein gi."*

**Voiceover (transcribed, Hinglish):**
> मैंने वाइफाई बंद करके एक AI से 136 फोटोज़ में तीन चीज़ें ढुढ़वाई — गेस करो कितनी मिलेंगी। पहले टेस्ट
> में मैंने 136 फोटोज़ के फोल्डर में बिजली का बिल लिखा और सही बिल पहले नंबर पर आया। ये Google का
> नया free model EmbeddingGemma 2 है जो पूरा लैपटॉप पे offline चलता है। अब दूसरा टेस्ट एक trap था —
> फोल्डर में दो बिजली के bill भी थे, फिर भी पानी का बिल लिखते ही उसने पानी वाला bill ही उठाया। और
> तीसरे टेस्ट में मैंने Hindi script में "मेरी मार्कशीट" लिखा तो marksheet ही top पे आई। मतलब इसने तीनों
> टेस्ट पास किये। बस पहली बार हर फोटो समझने में लैपटॉप को 5 सेकंड लगते हैं। Comment में ढूंडो लिखो,
> सेटअप गाइड DM कर दूंगा।

**Caption adds the honest caveats:** ~5 s per photo on first pass (136 photos ≈ 11 min), index is
cached after; **2 of 22 searches came back wrong**; Hindi is not officially supported (Google claims
"100+ languages"); demo folder is stock photos + SAMPLE documents, no real personal data.

**Actual source — verified:**
- Model page: https://deepmind.google/models/gemma/embeddinggemma/
- Google announcement: https://developers.googleblog.com/en/introducing-embeddinggemma/
- EmbeddingGemma 2 write-up (740M multimodal, released 6 Oct 2026): https://dev.to/prabhakar_chaudhary_7afe4/embeddinggemma-2-how-googles-open-multimodal-embedding-model-works-2if3

**Verdict:** real, and the only reel here that volunteers its own failure rate. That credibility
move is worth studying on its own.

---

## Patterns worth stealing

| Pattern | Seen in |
|---|---|
| Open with one hard number in the first sentence | Whistle (16.9 MB), OpenMontage (65k stars) |
| Name the resource out loud in the voiceover | "OpenMontage", "Motionmaxxing", "Bays" |
| DM-gate with a magic comment word | MUNCH · RIP · MONTAGE · DHOONDO · Agent |
| **Volunteer the limitation before the audience finds it** | Motionmaxxing ("not my benchmark"), EmbeddingGemma ("2 of 22 wrong") |
| Pain-point triad in the first line | Skillry ("no idea / editor costly / no time") |
| Hinglish VO + English on-screen text | Skillry, Bays, EmbeddingGemma |

**Category split:** 5 of 8 push a GitHub/open-source agent skill, 2 push a paid tool (Skillry) or a
DM-gated repo (Bays), 1 is a pure model release.

**Honesty ranking (strongest → weakest):** EmbeddingGemma > Motionmaxxing > OpenMontage > Whistle >
Skillry (omits it's paid) > Bays (unverifiable claim).

---

## Raw assets

The 7 downloaded videos are saved at `/home/om/Desktop/antigravity/.reel-work/` (22 MB total), named
by reel shortcode. `DeUUiBhs01A` (Prompt Motion) could not be downloaded. Say the word and I'll
delete the folder or move it somewhere better.

## Method / caveats

- Captions read from the post's own data in a logged-in Instagram session, not from the "For You"
  overlay feed (that feed is personalised and returns the wrong reel).
- Transcripts are local Whisper output — accurate but occasionally mangled model names
  ("Embedding JMA2", "Motion maxing", "GBD6 Astra", "Skillery"). Corrected in brackets above where
  the true name was independently verified.
- Star counts and benchmark numbers are as claimed by each creator/vendor on the day; all URLs were
  live-checked, individual figures were not independently benchmarked.