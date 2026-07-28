import { createLogger } from '@shared/logger'
import { exec, python } from '../voice/plugins/pythonRuntime'

const log = createLogger('video:imagegen')

/**
 * Local, FREE text-to-image generation via `diffusers` in the shared voice
 * Python env. diffusers + torch are already-common but OPTIONAL packages here;
 * when they (or a Python runtime) are absent this returns `{ ok:false,
 * unavailable:true }` and the caller degrades to a clear install hint rather
 * than failing. Never throws.
 *
 * Defaults to `stabilityai/sd-turbo` — a small, fast, permissively-licensed
 * model that runs on CPU in a few steps and downloads itself on first use.
 * The model's built-in safety checker is left ENABLED (do not disable it).
 */
const IMAGE_SCRIPT = `
import sys, json, os
try:
    import torch
    from diffusers import AutoPipelineForText2Image
except Exception as e:
    sys.stderr.write('no-diffusers: ' + repr(e)); sys.exit(3)
args = json.loads(sys.argv[1])
model = (args.get('model') or os.environ.get('CODEXA_IMAGE_MODEL') or 'stabilityai/sd-turbo')
out = args['out']
prompt = args['prompt']
neg = args.get('negativePrompt') or None
steps = max(1, int(args.get('steps') or 4))
w = int(args.get('width') or 512); h = int(args.get('height') or 512)
# Round to a multiple of 8 (diffusion models require it).
w = max(64, (w // 8) * 8); h = max(64, (h // 8) * 8)
seed = args.get('seed')
try:
    device = 'cuda' if torch.cuda.is_available() else 'cpu'
    dtype = torch.float16 if device == 'cuda' else torch.float32
    pipe = AutoPipelineForText2Image.from_pretrained(model, torch_dtype=dtype)
    pipe = pipe.to(device)
    try:
        pipe.set_progress_bar_config(disable=True)
    except Exception:
        pass
    kwargs = dict(prompt=prompt, num_inference_steps=steps, width=w, height=h,
                  guidance_scale=float(args.get('guidance', 0.0)))
    if neg:
        kwargs['negative_prompt'] = neg
    if seed is not None:
        kwargs['generator'] = torch.Generator(device='cpu').manual_seed(int(seed))
    image = pipe(**kwargs).images[0]
    image.save(out)
    print(json.dumps({"ok": True, "out": out}))
except Exception as e:
    sys.stderr.write('gen-failed: ' + repr(e)); sys.exit(4)
`

export interface ImageGenInput {
  prompt: string
  /** Absolute destination path (a .png). */
  out: string
  negativePrompt?: string
  width?: number
  height?: number
  steps?: number
  seed?: number
  model?: string
}

export interface ImageGenResult {
  ok: boolean
  out?: string
  reason?: string
  /** True when the cause is "diffusers/torch/Python not installed" (actionable). */
  unavailable?: boolean
}

/** Generate one image from a prompt to `input.out`. Graceful — never throws. */
export async function generateImage(input: ImageGenInput): Promise<ImageGenResult> {
  const py = await python()
  if (!py) return { ok: false, unavailable: true, reason: 'No Python runtime found for local image generation.' }
  try {
    // Generous timeout: the first run downloads the model, and CPU inference is slow.
    const out = await exec(py, ['-c', IMAGE_SCRIPT, JSON.stringify(input)], 900_000)
    const parsed = JSON.parse(out.trim()) as { ok?: boolean; out?: string }
    if (parsed.ok && parsed.out) return { ok: true, out: parsed.out }
    return { ok: false, reason: 'Image generation returned no file.' }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/no-diffusers/.test(msg)) return { ok: false, unavailable: true, reason: 'diffusers/torch not installed' }
    log.debug('image generation failed', err)
    return { ok: false, reason: msg.slice(0, 300) }
  }
}
